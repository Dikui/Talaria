import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { normalizeHubEndpoints } from "@talaria/data-foundation";

export const MARKET_DATA_HUB_CONFIG_FILE = "market-data-hub.json";

export interface MarketDataHubConfig {
  readonly url: string;
  readonly token: string;
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly restTimeoutMs?: number;
}

function validateOptionalPositiveMs(raw: unknown, field: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 50) {
    throw new Error(`market-data-hub.json requires ${field} to be an integer >= 50`);
  }
  return raw;
}

/**
 * Reads Cloud Market Data Hub connection settings with precedence:
 *   1. Environment variables `TALARIA_HUB_URL` + `TALARIA_HUB_TOKEN`
 *   2. `<dataDir>/market-data-hub.json` (`{ url, token }`)
 *
 * Returns `undefined` when neither source is configured so the daemon falls back
 * transparently to direct `MultiVenueMarketFeed`.
 */
export function readMarketDataHubConfig(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): MarketDataHubConfig | undefined {
  const envUrl = env.TALARIA_HUB_URL?.trim();
  const envToken = env.TALARIA_HUB_TOKEN?.trim();

  if (envUrl || envToken) {
    if (!envUrl || !envToken) {
      throw new Error(
        "Both TALARIA_HUB_URL and TALARIA_HUB_TOKEN must be set together when configuring the Hub via environment variables",
      );
    }
    normalizeHubEndpoints(envUrl);
    return {
      url: envUrl,
      token: envToken,
    };
  }

  const file = path.join(dataDir, MARKET_DATA_HUB_CONFIG_FILE);
  if (!existsSync(file)) {
    return undefined;
  }

  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${MARKET_DATA_HUB_CONFIG_FILE} must contain a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.url !== "string" || obj.url.trim().length === 0) {
    throw new Error(`${MARKET_DATA_HUB_CONFIG_FILE} requires a non-empty string 'url'`);
  }
  if (typeof obj.token !== "string" || obj.token.trim().length === 0) {
    throw new Error(`${MARKET_DATA_HUB_CONFIG_FILE} requires a non-empty string 'token'`);
  }

  const url = obj.url.trim();
  const token = obj.token.trim();
  normalizeHubEndpoints(url);

  const pingIntervalMs = validateOptionalPositiveMs(obj.pingIntervalMs, "pingIntervalMs");
  const pongTimeoutMs = validateOptionalPositiveMs(obj.pongTimeoutMs, "pongTimeoutMs");
  const restTimeoutMs = validateOptionalPositiveMs(obj.restTimeoutMs, "restTimeoutMs");

  return {
    url,
    token,
    ...(pingIntervalMs !== undefined ? { pingIntervalMs } : {}),
    ...(pongTimeoutMs !== undefined ? { pongTimeoutMs } : {}),
    ...(restTimeoutMs !== undefined ? { restTimeoutMs } : {}),
  };
}
