import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BINANCE_VENUE,
  HUB_DEFAULT_PORT,
  HUB_PING_INTERVAL_MS,
  HUB_PONG_TIMEOUT_MS,
  HUB_RETENTION_MS,
  OKX_VENUE,
} from "@talaria/data-foundation/feeds";
import { DerivativeKindSchema, TimeframeSchema } from "@talaria/types";

export const HubBarPinSchema = z.object({
  instrumentId: z.string().min(1),
  timeframes: z.array(TimeframeSchema).min(1).default(["1m"]),
});

export const HubDerivativePinSchema = z.object({
  instrumentId: z.string().min(1),
  kinds: z.array(DerivativeKindSchema).min(1),
});

export const HubCollectorConfigSchema = z.object({
  bars: z.array(HubBarPinSchema).default([]),
  derivatives: z.array(HubDerivativePinSchema).default([]),
  tickerVenues: z.array(z.string().min(1)).default([]),
});

export type HubCollectorConfig = z.infer<typeof HubCollectorConfigSchema>;

export const HubConfigSchema = z.object({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(0).max(65_535).default(HUB_DEFAULT_PORT),
  authToken: z.string().min(1),
  dataDir: z.string().min(1).default("./data/market-hub"),
  retentionHours: z.number().int().positive().max(24 * 14).default(48),
  maxMemoryEvents: z.number().int().min(100).max(500_000).default(50_000),
  maxReplayChunkSize: z.number().int().min(1).max(4_096).default(256),
  maxPendingQueueSize: z.number().int().min(64).max(100_000).default(10_000),
  pingIntervalMs: z.number().int().min(50).max(60_000).default(HUB_PING_INTERVAL_MS),
  pongTimeoutMs: z.number().int().min(50).max(60_000).default(HUB_PONG_TIMEOUT_MS),
  pruneIntervalMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
  barsCacheTtlMs: z.number().int().min(0).max(60_000).default(2_000),
  derivativesCacheTtlMs: z.number().int().min(0).max(60_000).default(3_000),
  tickersCacheTtlMs: z.number().int().min(0).max(60_000).default(3_000),
  instrumentsCacheTtlMs: z.number().int().min(0).max(3_600_000).default(60_000),
  maxHttpRequestsPerMinute: z.number().int().min(10).max(60_000).default(600),
  venues: z.array(z.string().min(1)).min(1).default([BINANCE_VENUE, OKX_VENUE]),
  collector: HubCollectorConfigSchema.default({ bars: [], derivatives: [], tickerVenues: [] }),
});

export type HubConfig = z.infer<typeof HubConfigSchema>;

export function resolveRetentionMs(config: Pick<HubConfig, "retentionHours">): number {
  if (config.retentionHours === 48) {
    return HUB_RETENTION_MS;
  }
  return config.retentionHours * 60 * 60 * 1_000;
}

function parseEnvInt(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer value for ${name}: ${raw}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Out-of-range integer value for ${name}: ${raw}`);
  }
  return parsed;
}

export function loadHubConfig(options?: {
  readonly configPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): HubConfig {
  const env = options?.env ?? process.env;
  let fileData: Record<string, unknown> = {};

  if (options?.configPath) {
    const resolvedPath = path.resolve(options.configPath);
    const rawText = readFileSync(resolvedPath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Hub config file must contain a JSON object: ${resolvedPath}`);
    }
    fileData = { ...(parsed as Record<string, unknown>) };
  }

  const hostEnv = env.TALARIA_HUB_HOST?.trim();
  const portEnv = parseEnvInt("TALARIA_HUB_PORT", env.TALARIA_HUB_PORT);
  const tokenEnv = env.TALARIA_HUB_TOKEN?.trim();
  const dataDirEnv = env.TALARIA_HUB_DATA_DIR?.trim();
  const retentionHoursEnv = parseEnvInt("TALARIA_HUB_RETENTION_HOURS", env.TALARIA_HUB_RETENTION_HOURS);

  const merged: Record<string, unknown> = {
    ...fileData,
    ...(hostEnv ? { host: hostEnv } : {}),
    ...(portEnv !== undefined ? { port: portEnv } : {}),
    ...(tokenEnv ? { authToken: tokenEnv } : {}),
    ...(dataDirEnv ? { dataDir: dataDirEnv } : {}),
    ...(retentionHoursEnv !== undefined ? { retentionHours: retentionHoursEnv } : {}),
  };

  if (typeof merged.authToken !== "string" || merged.authToken.trim().length === 0) {
    throw new Error(
      "Missing Hub auth token: set TALARIA_HUB_TOKEN or provide non-empty authToken in config",
    );
  }

  return HubConfigSchema.parse({
    ...merged,
    authToken: merged.authToken.trim(),
    venues: Array.isArray(merged.venues)
      ? merged.venues.map((v) => String(v).trim().toLowerCase())
      : merged.venues,
  });
}
