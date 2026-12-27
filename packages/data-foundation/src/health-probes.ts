export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;
export const MIN_RATE_LIMIT_BACKOFF_MS = 5_000;

/** A venue rejected this instrument/kind. Reconnecting the transport cannot fix it. */
export class UnsupportedDerivativeChannelError extends Error {
  override readonly name = "UnsupportedDerivativeChannelError";
}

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

export type ExchangeAccessErrorCode = "EXCHANGE_GEO_BLOCKED" | "EXCHANGE_ACCESS_FORBIDDEN";

/**
 * Thrown when an exchange rejects egress with HTTP 451 (geo restriction) or HTTP 403 (WAF block)
 * so outer reconnect loops transition to OFFLINE instead of retrying blindly.
 */
export class ExchangeAccessBlockedError extends Error {
  readonly venue: string;
  readonly scope: string;
  readonly status: 451 | 403;
  readonly code: ExchangeAccessErrorCode;

  constructor(params: {
    readonly venue: string;
    readonly scope: string;
    readonly status: 451 | 403;
    readonly code: ExchangeAccessErrorCode;
    readonly message: string;
  }) {
    super(params.message);
    this.name = "ExchangeAccessBlockedError";
    this.venue = params.venue;
    this.scope = params.scope;
    this.status = params.status;
    this.code = params.code;
  }
}

export function parseExchangeAccessBlockedStatus(err: unknown): 451 | 403 | null {
  if (err instanceof ExchangeAccessBlockedError) {
    return err.status;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/\b451\b|Unavailable For Legal Reasons|restricted location/i.test(message)) {
    return 451;
  }
  if (/Unexpected server response:\s*403\b|Binance HTTP 403\b|WAF Limit/i.test(message)) {
    return 403;
  }
  return null;
}

export function isExchangeAccessBlockedError(err: unknown): boolean {
  return parseExchangeAccessBlockedStatus(err) !== null;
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

export function extractVenueFromInstrumentId(instrumentId: string): string | undefined {
  const idx = instrumentId.indexOf(":");
  if (idx <= 0) {
    return undefined;
  }
  return instrumentId.slice(0, idx).toLowerCase();
}
