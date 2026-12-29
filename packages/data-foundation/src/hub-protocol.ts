import {
  DERIVATIVE_KINDS,
  HEALTH_STATES,
  TIMEFRAMES,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type HealthState,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type Timeframe,
} from "@talaria/types";
import type { BarCoverageInterval } from "./coverage-intervals.js";

export const HUB_PROTOCOL_VERSION = 1 as const;
export const HUB_WS_PATH = "/ws/stream" as const;
export const HUB_DEFAULT_PORT = 8787 as const;
export const HUB_PING_INTERVAL_MS = 10_000 as const;
/** Wait duration after sending a Ping frame before terminating the socket (10s + 8s = 18s < 20s). */
export const HUB_PONG_TIMEOUT_MS = 8_000 as const;
export const HUB_RETENTION_MS = 48 * 60 * 60 * 1_000;

export const HUB_API_PATHS = {
  health: "/api/v1/health",
  instruments: "/api/v1/instruments",
  bars: "/api/v1/bars",
  derivatives: "/api/v1/derivatives",
  tickers: "/api/v1/tickers",
} as const;

const TIMEFRAME_SET: ReadonlySet<string> = new Set(TIMEFRAMES);
const DERIVATIVE_KIND_SET: ReadonlySet<string> = new Set(DERIVATIVE_KINDS);
const HEALTH_STATE_SET: ReadonlySet<string> = new Set(HEALTH_STATES);

export interface ValidationIssue {
  readonly message: string;
}

export type ValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: { readonly issues: readonly ValidationIssue[] } };

function fail<T>(message: string): ValidationResult<T> {
  return { success: false, error: { issues: [{ message }] } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown, minLength: number): value is string[] {
  if (!Array.isArray(value) || value.length < minLength) {
    return false;
  }
  return value.every((item) => isNonEmptyString(item));
}

export type ParsedHubChannel =
  | {
      readonly kind: "bars";
      readonly channel: string;
      readonly venue: string;
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
    }
  | {
      readonly kind: "derivatives";
      readonly channel: string;
      readonly venue: string;
      readonly instrumentId: string;
      readonly derivativeKind: DerivativeKind;
    }
  | {
      readonly kind: "tickers";
      readonly channel: string;
      readonly venue: string;
    };

function extractVenuePrefix(instrumentId: string): string | null {
  const colonIdx = instrumentId.indexOf(":");
  if (colonIdx <= 0 || colonIdx === instrumentId.length - 1) {
    return null;
  }
  const venue = instrumentId.slice(0, colonIdx).trim().toLowerCase();
  if (!/^[a-z0-9_]+$/.test(venue)) {
    return null;
  }
  return venue;
}

export function formatBarChannel(instrumentId: string, timeframe: Timeframe): string {
  return `bars:${instrumentId}:${timeframe}`;
}

export function formatDerivativeChannel(instrumentId: string, kind: DerivativeKind): string {
  return `derivatives:${instrumentId}:${kind}`;
}

/**
 * Formats the ephemeral `tickers:<venue>` broadcast channel.
 * Ticker snapshots are transient fan-out events backed by `hub_latest_tickers`
 * (throttled snapshot persistence only) and are NOT appended to `hub_events`
 * or replayed on `(hubBootId, lastSeq)` resume.
 */
export function formatTickersChannel(venue: string): string {
  return `tickers:${venue.trim().toLowerCase()}`;
}

/**
 * Parses and validates a canonical Hub channel string while preserving strict venue isolation.
 * Returns `null` if the channel syntax, venue prefix, timeframe, or derivative kind is invalid.
 */
export function parseHubChannel(rawChannel: string): ParsedHubChannel | null {
  const channel = rawChannel.trim();
  if (channel.length === 0) {
    return null;
  }

  if (channel.startsWith("bars:")) {
    const rest = channel.slice("bars:".length);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon <= 0 || lastColon === rest.length - 1) {
      return null;
    }
    const instrumentId = rest.slice(0, lastColon);
    const timeframe = rest.slice(lastColon + 1);
    const venue = extractVenuePrefix(instrumentId);
    if (!venue || !TIMEFRAME_SET.has(timeframe)) {
      return null;
    }
    return {
      kind: "bars",
      channel,
      venue,
      instrumentId,
      timeframe: timeframe as Timeframe,
    };
  }

  if (channel.startsWith("derivatives:")) {
    const rest = channel.slice("derivatives:".length);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon <= 0 || lastColon === rest.length - 1) {
      return null;
    }
    const instrumentId = rest.slice(0, lastColon);
    const derivativeKind = rest.slice(lastColon + 1);
    const venue = extractVenuePrefix(instrumentId);
    if (!venue || !DERIVATIVE_KIND_SET.has(derivativeKind)) {
      return null;
    }
    return {
      kind: "derivatives",
      channel,
      venue,
      instrumentId,
      derivativeKind: derivativeKind as DerivativeKind,
    };
  }

  if (channel.startsWith("tickers:")) {
    const venue = channel.slice("tickers:".length).trim().toLowerCase();
    if (!/^[a-z0-9_]+$/.test(venue)) {
      return null;
    }
    return {
      kind: "tickers",
      channel: `tickers:${venue}`,
      venue,
    };
  }

  return null;
}

export type HubClientFrame =
  | { readonly type: "subscribe"; readonly channels: readonly string[] }
  | { readonly type: "unsubscribe"; readonly channels: readonly string[] }
  | {
      readonly type: "resume";
      readonly hubBootId: string;
      readonly lastSeq: number;
      readonly channels: readonly string[];
    };

export type HubResumeResetReason = "boot_mismatch" | "seq_evicted";

export interface HubVenueHealth {
  readonly venue: string;
  readonly status: HealthState;
  readonly connected: boolean;
  readonly activeStreams: number;
  readonly unsupportedChannels?: readonly string[];
  readonly activeAnomalyCount: number;
  readonly degradedNotice: string | null;
  readonly lastEventTs?: number;
  readonly lastError?: string;
  readonly lastErrorTs?: number;
  readonly rateLimitRetryUntilTs?: number;
}

export type HubServerFrame =
  | { readonly type: "welcome"; readonly hubBootId: string; readonly headSeq: number }
  | {
      readonly type: "replay_start";
      readonly hubBootId: string;
      readonly fromSeq: number;
      readonly toSeq: number;
      /** These channels were not continuously collected since the requested cursor. */
      readonly backfillChannels?: readonly string[];
    }
  | {
      readonly type: "event";
      readonly seq: number;
      readonly channel: string;
      readonly tsAvailable: number;
      readonly payload: unknown;
      /** False only for ephemeral unclosed forming-bar live previews (seq is 0). */
      readonly replayable?: boolean;
    }
  | { readonly type: "replay_complete"; readonly hubBootId: string; readonly headSeq: number }
  | {
      readonly type: "resume_reset";
      readonly reason: HubResumeResetReason;
      readonly hubBootId: string;
      readonly headSeq: number;
    }
  | { readonly type: "health"; readonly venues: Record<string, unknown> }
  | { readonly type: "error"; readonly code: string; readonly message: string };

export const HubResumeResetReasonSchema = {
  safeParse(raw: unknown): ValidationResult<HubResumeResetReason> {
    if (raw === "boot_mismatch" || raw === "seq_evicted") {
      return { success: true, data: raw };
    }
    return fail("Expected 'boot_mismatch' or 'seq_evicted'");
  },
};

export const HubVenueHealthSchema = {
  safeParse(raw: unknown): ValidationResult<HubVenueHealth> {
    if (!isPlainObject(raw)) {
      return fail("Expected HubVenueHealth object");
    }
    if (!isNonEmptyString(raw.venue)) {
      return fail("Expected non-empty venue");
    }
    if (typeof raw.status !== "string" || !HEALTH_STATE_SET.has(raw.status)) {
      return fail("Invalid venue health status");
    }
    if (typeof raw.connected !== "boolean") {
      return fail("Expected boolean connected");
    }
    if (!isNonNegativeInt(raw.activeStreams)) {
      return fail("Expected non-negative integer activeStreams");
    }
    if (raw.unsupportedChannels !== undefined && !isStringArray(raw.unsupportedChannels, 0)) {
      return fail("Invalid unsupportedChannels");
    }
    if (!isNonNegativeInt(raw.activeAnomalyCount)) {
      return fail("Expected non-negative integer activeAnomalyCount");
    }
    if (raw.degradedNotice !== null && !isNonEmptyString(raw.degradedNotice)) {
      return fail("Expected string or null degradedNotice");
    }
    if (raw.lastEventTs !== undefined && !isNonNegativeInt(raw.lastEventTs)) {
      return fail("Invalid lastEventTs");
    }
    if (raw.lastError !== undefined && !isNonEmptyString(raw.lastError)) {
      return fail("Invalid lastError");
    }
    if (raw.lastErrorTs !== undefined && !isNonNegativeInt(raw.lastErrorTs)) {
      return fail("Invalid lastErrorTs");
    }
    if (raw.rateLimitRetryUntilTs !== undefined && !isNonNegativeInt(raw.rateLimitRetryUntilTs)) {
      return fail("Invalid rateLimitRetryUntilTs");
    }
    return {
      success: true,
      data: {
        venue: raw.venue,
        status: raw.status as HealthState,
        connected: raw.connected,
        activeStreams: raw.activeStreams,
        ...(raw.unsupportedChannels !== undefined ? { unsupportedChannels: raw.unsupportedChannels } : {}),
        activeAnomalyCount: raw.activeAnomalyCount,
        degradedNotice: raw.degradedNotice,
        ...(raw.lastEventTs !== undefined ? { lastEventTs: raw.lastEventTs } : {}),
        ...(raw.lastError !== undefined ? { lastError: raw.lastError } : {}),
        ...(raw.lastErrorTs !== undefined ? { lastErrorTs: raw.lastErrorTs } : {}),
        ...(raw.rateLimitRetryUntilTs !== undefined
          ? { rateLimitRetryUntilTs: raw.rateLimitRetryUntilTs }
          : {}),
      },
    };
  },
};

export const HubClientFrameSchema = {
  safeParse(raw: unknown): ValidationResult<HubClientFrame> {
    if (!isPlainObject(raw) || typeof raw.type !== "string") {
      return fail("Expected HubClientFrame object with string 'type'");
    }
    switch (raw.type) {
      case "subscribe":
        if (!isStringArray(raw.channels, 1)) {
          return fail("subscribe.channels must be a non-empty array of strings");
        }
        return { success: true, data: { type: "subscribe", channels: raw.channels } };
      case "unsubscribe":
        if (!isStringArray(raw.channels, 1)) {
          return fail("unsubscribe.channels must be a non-empty array of strings");
        }
        return { success: true, data: { type: "unsubscribe", channels: raw.channels } };
      case "resume":
        if (!isNonEmptyString(raw.hubBootId)) {
          return fail("resume.hubBootId must be a non-empty string");
        }
        if (!isNonNegativeInt(raw.lastSeq)) {
          return fail("resume.lastSeq must be a non-negative safe integer");
        }
        if (!isStringArray(raw.channels, 0)) {
          return fail("resume.channels must be an array of non-empty strings");
        }
        return {
          success: true,
          data: {
            type: "resume",
            hubBootId: raw.hubBootId,
            lastSeq: raw.lastSeq,
            channels: raw.channels,
          },
        };
      default:
        return fail(`Unknown HubClientFrame type: ${raw.type}`);
    }
  },
};

export const HubServerFrameSchema = {
  safeParse(raw: unknown): ValidationResult<HubServerFrame> {
    if (!isPlainObject(raw) || typeof raw.type !== "string") {
      return fail("Expected HubServerFrame object with string 'type'");
    }
    switch (raw.type) {
      case "welcome":
        if (!isNonEmptyString(raw.hubBootId) || !isNonNegativeInt(raw.headSeq)) {
          return fail("Invalid welcome frame");
        }
        return {
          success: true,
          data: { type: "welcome", hubBootId: raw.hubBootId, headSeq: raw.headSeq },
        };
      case "replay_start":
        if (
          !isNonEmptyString(raw.hubBootId) ||
          !isNonNegativeInt(raw.fromSeq) ||
          !isNonNegativeInt(raw.toSeq) ||
          (raw.backfillChannels !== undefined && !isStringArray(raw.backfillChannels, 0))
        ) {
          return fail("Invalid replay_start frame");
        }
        return {
          success: true,
          data: {
            type: "replay_start",
            hubBootId: raw.hubBootId,
            fromSeq: raw.fromSeq,
            toSeq: raw.toSeq,
            ...(raw.backfillChannels !== undefined ? { backfillChannels: raw.backfillChannels } : {}),
          },
        };
      case "event":
        if (
          !isNonNegativeInt(raw.seq) ||
          !isNonEmptyString(raw.channel) ||
          !isNonNegativeInt(raw.tsAvailable) ||
          (raw.replayable !== undefined && typeof raw.replayable !== "boolean")
        ) {
          return fail("Invalid event frame");
        }
        return {
          success: true,
          data: {
            type: "event",
            seq: raw.seq,
            channel: raw.channel,
            tsAvailable: raw.tsAvailable,
            payload: raw.payload,
            ...(raw.replayable !== undefined ? { replayable: raw.replayable } : {}),
          },
        };
      case "replay_complete":
        if (!isNonEmptyString(raw.hubBootId) || !isNonNegativeInt(raw.headSeq)) {
          return fail("Invalid replay_complete frame");
        }
        return {
          success: true,
          data: { type: "replay_complete", hubBootId: raw.hubBootId, headSeq: raw.headSeq },
        };
      case "resume_reset": {
        const reason = HubResumeResetReasonSchema.safeParse(raw.reason);
        if (!reason.success || !isNonEmptyString(raw.hubBootId) || !isNonNegativeInt(raw.headSeq)) {
          return fail("Invalid resume_reset frame");
        }
        return {
          success: true,
          data: {
            type: "resume_reset",
            reason: reason.data,
            hubBootId: raw.hubBootId,
            headSeq: raw.headSeq,
          },
        };
      }
      case "health":
        if (!isPlainObject(raw.venues)) {
          return fail("Invalid health frame");
        }
        return {
          success: true,
          data: { type: "health", venues: raw.venues },
        };
      case "error":
        if (!isNonEmptyString(raw.code) || !isNonEmptyString(raw.message)) {
          return fail("Invalid error frame");
        }
        return {
          success: true,
          data: { type: "error", code: raw.code, message: raw.message },
        };
      default:
        return fail(`Unknown HubServerFrame type: ${raw.type}`);
    }
  },
};

export interface HubHealthResponse {
  readonly ok: boolean;
  readonly status: HealthState;
  readonly hubBootId: string;
  readonly minSeq: number;
  readonly headSeq: number;
  readonly retentionMs: number;
  readonly bufferedEvents: number;
  readonly uptimeMs: number;
  readonly wsClients: number;
  readonly venues: Record<string, HubVenueHealth>;
  readonly updatedTs: number;
}

export interface HubInstrumentsResponse {
  readonly venue?: string;
  readonly instruments: readonly Instrument[];
  readonly updatedTs: number;
}

export interface HubBarsResponse {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly bars: readonly BarRecord[];
  readonly coveredRanges: readonly BarCoverageInterval[];
  readonly degraded: boolean;
  readonly updatedTs: number;
}

export interface HubDerivativesResponse {
  readonly instrumentId: string;
  readonly kinds: readonly DerivativeKind[];
  readonly derivatives: readonly DerivativeRecord[];
  readonly degraded: boolean;
  readonly updatedTs: number;
}

export interface HubTickersResponse {
  readonly venue: string;
  readonly tickers: readonly MarketTickerSnapshot[];
  readonly updatedTs: number;
}

export type HubReplayPayload = MarketTickEvent | DerivativeRecord | readonly MarketTickerSnapshot[];
