import type {
  AnomalyListFilter,
  ComponentCheckStatus,
  HealthReader,
  HealthReporter,
  SystemAnomalyRecord,
} from "@talaria/types";

export const CLOCK_SKEW_WARN_MS = 2_000;
export const CLOCK_SKEW_ERROR_MS = 5_000;
export const DEFAULT_CLOCK_SKEW_INTERVAL_MS = 300_000;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;
export const MIN_RATE_LIMIT_BACKOFF_MS = 5_000;

export interface ParsedRateLimitErrorInfo {
  readonly status: 418 | 429;
  readonly code: "RATE_LIMIT_IP_BANNED" | "RATE_LIMIT_EXCEEDED";
  readonly retryUntilTs: number;
  readonly isBan: boolean;
}

/**
 * Thrown when a venue/scope is inside an active rate-limit or IP-ban cooldown window
 * so outer reconnect loops can sleep until `retryUntilTs` instead of hammering the exchange.
 */
export class RateLimitCooldownError extends Error {
  readonly venue: string;
  readonly scope: string;
  readonly retryUntilTs: number;
  readonly status?: number;
  readonly code: "RATE_LIMIT_IP_BANNED" | "RATE_LIMIT_EXCEEDED";

  constructor(params: {
    readonly venue: string;
    readonly scope: string;
    readonly retryUntilTs: number;
    readonly status?: number;
    readonly code: "RATE_LIMIT_IP_BANNED" | "RATE_LIMIT_EXCEEDED";
    readonly message: string;
  }) {
    super(params.message);
    this.name = "RateLimitCooldownError";
    this.venue = params.venue;
    this.scope = params.scope;
    this.retryUntilTs = params.retryUntilTs;
    if (params.status !== undefined) {
      this.status = params.status;
    }
    this.code = params.code;
  }
}

export function parseRateLimitErrorInfo(
  err: unknown,
  nowTs: number,
  fallbackBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
): ParsedRateLimitErrorInfo | null {
  if (err instanceof RateLimitCooldownError) {
    const isBan = err.code === "RATE_LIMIT_IP_BANNED" || err.status === 418;
    return {
      status: isBan ? 418 : 429,
      code: err.code,
      retryUntilTs: err.retryUntilTs,
      isBan,
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  const banIndicator = /\b418\b|I'm a Teapot|IP\([^)]*\)\s+banned until\s+(\d+)|banned until\s+(\d+)/i;
  if (banIndicator.test(message)) {
    const banMatch = /banned until\s+(\d+)/i.exec(message);
    const parsedBanTs = banMatch ? parseNonNegativeInt(banMatch[1]) : null;
    const retryUntilTs =
      parsedBanTs !== null && parsedBanTs > nowTs
        ? parsedBanTs
        : nowTs + Math.max(fallbackBackoffMs, MIN_RATE_LIMIT_BACKOFF_MS);
    return {
      status: 418,
      code: "RATE_LIMIT_IP_BANNED",
      retryUntilTs,
      isBan: true,
    };
  }

  const cooldownMatch = /rate-limited until [^()]*\((\d+)\)/i.exec(message);
  if (cooldownMatch) {
    const parsedTs = parseNonNegativeInt(cooldownMatch[1]);
    if (parsedTs !== null && parsedTs > nowTs) {
      return {
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        retryUntilTs: parsedTs,
        isBan: false,
      };
    }
  }

  if (/\b429\b|Too Many Requests|50011|"code"\s*:\s*-1003/i.test(message)) {
    return {
      status: 429,
      code: "RATE_LIMIT_EXCEEDED",
      retryUntilTs: nowTs + Math.max(fallbackBackoffMs, MIN_RATE_LIMIT_BACKOFF_MS),
      isBan: false,
    };
  }

  return null;
}

export function extractRetryUntilTsFromError(err: unknown, nowTs: number): number | null {
  if (err instanceof RateLimitCooldownError) {
    return err.retryUntilTs > nowTs ? err.retryUntilTs : null;
  }
  const info = parseRateLimitErrorInfo(err, nowTs);
  return info && info.retryUntilTs > nowTs ? info.retryUntilTs : null;
}

export interface HeadersLike {
  get?(name: string): string | null;
  entries?(): IterableIterator<[string, string]>;
  forEach?(callbackfn: (value: string, key: string) => void): void;
}

export function parseNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function getHeaderCaseInsensitive(
  headers: HeadersLike | undefined,
  name: string,
): string | null {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === "function") {
    const lower = headers.get(name.toLowerCase());
    if (lower !== null && lower !== undefined) {
      return lower;
    }
    const exact = headers.get(name);
    if (exact !== null && exact !== undefined) {
      return exact;
    }
    const upper = headers.get(name.toUpperCase());
    if (upper !== null && upper !== undefined) {
      return upper;
    }
  }
  const target = name.toLowerCase();
  if (typeof headers.entries === "function") {
    for (const [k, v] of headers.entries()) {
      if (k.toLowerCase() === target) {
        return v;
      }
    }
  }
  if (typeof headers.forEach === "function") {
    let found: string | null = null;
    headers.forEach((v, k) => {
      if (found === null && k.toLowerCase() === target) {
        found = v;
      }
    });
    return found;
  }
  return null;
}

export function parseRetryAfterUntilTs(
  headers: HeadersLike | undefined,
  nowTs: number,
  fallbackBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
): number {
  const raw = getHeaderCaseInsensitive(headers, "retry-after");
  const retryAfterSec = parseNonNegativeInt(raw);
  if (retryAfterSec !== null && retryAfterSec > 0) {
    return nowTs + Math.max(retryAfterSec * 1_000, MIN_RATE_LIMIT_BACKOFF_MS);
  }
  return nowTs + Math.max(fallbackBackoffMs, MIN_RATE_LIMIT_BACKOFF_MS);
}

export interface ParsedBinanceWeightHeader {
  readonly headerName: string;
  readonly windowSuffix: string;
  readonly usedWeight: number;
}

/**
 * Extracts `X-MBX-USED-WEIGHT-1M` and any `X-MBX-USED-WEIGHT-*` headers from a Binance HTTP response.
 */
export function parseBinanceUsedWeightHeaders(
  headers: HeadersLike | undefined,
): readonly ParsedBinanceWeightHeader[] {
  if (!headers) {
    return [];
  }
  const byHeader = new Map<string, ParsedBinanceWeightHeader>();
  const recordEntry = (rawKey: string, rawVal: string | null | undefined): void => {
    if (rawVal === null || rawVal === undefined) {
      return;
    }
    const lower = rawKey.toLowerCase();
    if (!lower.startsWith("x-mbx-used-weight-")) {
      return;
    }
    const parsed = parseNonNegativeInt(rawVal);
    if (parsed === null) {
      return;
    }
    const suffix = lower.slice("x-mbx-used-weight-".length);
    if (!suffix) {
      return;
    }
    byHeader.set(lower, {
      headerName: lower,
      windowSuffix: suffix,
      usedWeight: parsed,
    });
  };

  if (typeof headers.entries === "function") {
    for (const [k, v] of headers.entries()) {
      recordEntry(k, v);
    }
  } else if (typeof headers.forEach === "function") {
    headers.forEach((v, k) => {
      recordEntry(k, v);
    });
  }

  for (const candidate of [
    "x-mbx-used-weight-1m",
    "X-MBX-USED-WEIGHT-1M",
    "x-mbx-used-weight-5m",
    "X-MBX-USED-WEIGHT-5M",
    "x-mbx-used-weight-1h",
    "X-MBX-USED-WEIGHT-1H",
  ]) {
    const val = headers.get?.(candidate);
    if (val !== null && val !== undefined) {
      recordEntry(candidate, val);
    }
  }

  return Array.from(byHeader.values());
}

/**
 * Evaluates local vs exchange clock drift and emits or resolves `NET_CLOCK_SKEW`.
 * Returns whether `NET_CLOCK_SKEW` is currently active after this evaluation.
 */
export function reportClockSkewCheck(params: {
  readonly health: HealthReporter;
  readonly venue: string;
  readonly serverTimeMs: number;
  readonly localTs: number;
  readonly wasActive: boolean;
}): boolean {
  const { health, venue, serverTimeMs, localTs, wasActive } = params;
  const driftMs = Math.abs(serverTimeMs - localTs);
  const streamKey = `${venue}:clock`;
  const componentId = `clock:${venue}`;

  if (driftMs > CLOCK_SKEW_ERROR_MS) {
    health.reportAnomaly({
      code: "NET_CLOCK_SKEW",
      category: "network",
      severity: "error",
      sourceLayer: "data-foundation",
      venue,
      streamKey,
      ts: localTs,
      message: `Clock skew ${driftMs}ms exceeds 5000ms threshold against ${venue} server time`,
      metadata: { componentId, driftMs, serverTimeMs, localTs },
    });
    health.recordComponentCheck({
      componentId,
      sourceLayer: "data-foundation",
      status: "warn",
      venue,
      streamKey,
      checkedTs: localTs,
      message: `Clock skew ${driftMs}ms (>5000ms)`,
      details: { driftMs, severity: "error" },
    });
    return true;
  }

  if (driftMs > CLOCK_SKEW_WARN_MS) {
    health.reportAnomaly({
      code: "NET_CLOCK_SKEW",
      category: "network",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue,
      streamKey,
      ts: localTs,
      message: `Clock skew ${driftMs}ms exceeds 2000ms threshold against ${venue} server time`,
      metadata: { componentId, driftMs, serverTimeMs, localTs },
    });
    health.recordComponentCheck({
      componentId,
      sourceLayer: "data-foundation",
      status: "warn",
      venue,
      streamKey,
      checkedTs: localTs,
      message: `Clock skew ${driftMs}ms (>2000ms)`,
      details: { driftMs, severity: "warn" },
    });
    return true;
  }

  if (wasActive) {
    health.resolveAnomaly({
      code: "NET_CLOCK_SKEW",
      venue,
      streamKey,
      ts: localTs,
      reason: "clock_skew_within_threshold",
    });
  }
  const passStatus: ComponentCheckStatus = "pass";
  health.recordComponentCheck({
    componentId,
    sourceLayer: "data-foundation",
    status: passStatus,
    venue,
    streamKey,
    checkedTs: localTs,
    details: { driftMs },
  });
  return false;
}

export function extractVenueFromInstrumentId(instrumentId: string): string | undefined {
  const idx = instrumentId.indexOf(":");
  if (idx <= 0) {
    return undefined;
  }
  return instrumentId.slice(0, idx).toLowerCase();
}

export function isHealthReader(
  health: HealthReporter,
): health is HealthReporter & HealthReader {
  return typeof (health as Partial<HealthReader>).listAnomalies === "function";
}

export function listActiveHealthAnomalies(
  health: HealthReporter,
  filter?: Omit<AnomalyListFilter, "status">,
): readonly SystemAnomalyRecord[] {
  if (!isHealthReader(health)) {
    return [];
  }
  try {
    return health.listAnomalies({
      ...(filter ?? {}),
      status: "active",
    });
  } catch {
    return [];
  }
}
