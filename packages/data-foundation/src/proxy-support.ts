import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import tls from "node:tls";

const DEFAULT_SCUTIL_TIMEOUT_MS = 1_500;
const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const REQUIRED_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

let cachedSystemProxy:
  | {
      readonly value: string | null;
      readonly expiresAt: number;
    }
  | null = null;

/** Resets cached macOS system proxy lookup (intended for tests). */
export function resetSystemProxyCacheForTests(): void {
  cachedSystemProxy = null;
}

/**
 * Normalizes an HTTP/HTTPS proxy string into a canonical URL without trailing slash.
 * Returns null for empty values, unsupported schemes (such as socks5), or malformed inputs.
 */
export function normalizeHttpProxyUrl(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let candidate = trimmed;
  if (!candidate.includes("://")) {
    if (!/^[^/\s]+:\d{1,5}$/.test(candidate)) {
      return null;
    }
    candidate = `http://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }

  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }

  const normalized = parsed.toString();
  return normalized.endsWith("/") && parsed.pathname === "/" && !parsed.search && !parsed.hash
    ? normalized.slice(0, -1)
    : normalized;
}

/**
 * Parses macOS `scutil --proxy` output and extracts an enabled HTTP/HTTPS proxy URL.
 * Prefers HTTPS proxy settings over HTTP proxy settings when both are enabled.
 */
export function parseScutilProxyOutput(output: string): string | null {
  if (!output) {
    return null;
  }
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    fields.set(match[1]!, match[2]!);
  }

  const pickPair = (enableKey: string, hostKey: string, portKey: string): string | null => {
    if (fields.get(enableKey) !== "1") {
      return null;
    }
    const host = fields.get(hostKey)?.trim() ?? "";
    const portRaw = fields.get(portKey)?.trim() ?? "";
    if (!host || !/^\d{1,5}$/.test(portRaw)) {
      return null;
    }
    const port = Number.parseInt(portRaw, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    return normalizeHttpProxyUrl(`http://${host}:${port}`);
  };

  return (
    pickPair("HTTPSEnable", "HTTPSProxy", "HTTPSPort") ??
    pickPair("HTTPEnable", "HTTPProxy", "HTTPPort")
  );
}

/**
 * Parses Electron `session.resolveProxy(...)` PAC response strings such as
 * `"PROXY 127.0.0.1:7897; DIRECT"` or `"HTTPS proxy.local:8443"`.
 */
export function parseElectronProxyString(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const directives = raw
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (directives.length === 0) {
    return null;
  }

  for (let i = 0; i < directives.length; i += 1) {
    const directive = directives[i]!;
    const upper = directive.toUpperCase();
    if (i === 0 && upper === "DIRECT") {
      return null;
    }
    if (upper === "DIRECT") {
      continue;
    }
    const spaceIdx = directive.search(/\s+/);
    if (spaceIdx <= 0) {
      continue;
    }
    const scheme = directive.slice(0, spaceIdx).trim().toUpperCase();
    const target = directive.slice(spaceIdx).trim();
    if (!target) {
      continue;
    }
    if (scheme === "PROXY") {
      const normalized = normalizeHttpProxyUrl(`http://${target}`);
      if (normalized) {
        return normalized;
      }
    } else if (scheme === "HTTPS") {
      const normalized = normalizeHttpProxyUrl(`https://${target}`);
      if (normalized) {
        return normalized;
      }
    }
  }

  return null;
}

/**
 * Ensures loopback addresses (`127.0.0.1`, `localhost`, `::1`) are always excluded
 * from proxy routing alongside any caller-provided NO_PROXY entries.
 */
export function mergeNoProxyList(existing?: string): string {
  const seen = new Set<string>();
  const result: string[] = [];
  const addEntry = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    result.push(trimmed);
  };

  if (existing) {
    for (const part of existing.split(",")) {
      addEntry(part);
    }
  }
  for (const host of REQUIRED_NO_PROXY_HOSTS) {
    addEntry(host);
  }
  return result.join(",");
}

export interface DetectSystemHttpProxyOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly execScutil?: () => string;
  readonly now?: () => number;
  readonly skipCache?: boolean;
}

/**
 * Detects the active system HTTP/HTTPS proxy on macOS via `scutil --proxy`.
 * Automatically disabled under Vitest unless a mock `execScutil` is provided.
 */
export function detectSystemHttpProxy(options: DetectSystemHttpProxyOptions = {}): string | null {
  const env = options.env ?? process.env;
  if (env.TALARIA_DISABLE_SYSTEM_PROXY === "1") {
    return null;
  }
  if (Boolean(env.VITEST) && !options.execScutil) {
    return null;
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return null;
  }

  const nowFn = options.now ?? (() => Date.now());
  const useCache = !options.execScutil && !options.skipCache;
  if (useCache && cachedSystemProxy && nowFn() < cachedSystemProxy.expiresAt) {
    return cachedSystemProxy.value;
  }

  let detected: string | null = null;
  try {
    const rawOutput = options.execScutil
      ? options.execScutil()
      : execFileSync("scutil", ["--proxy"], {
          encoding: "utf8",
          timeout: DEFAULT_SCUTIL_TIMEOUT_MS,
        });
    detected = parseScutilProxyOutput(rawOutput);
  } catch {
    detected = null;
  }

  if (useCache) {
    cachedSystemProxy = {
      value: detected,
      expiresAt: nowFn() + SYSTEM_PROXY_CACHE_TTL_MS,
    };
  }
  return detected;
}

export interface ResolveUpstreamProxyUrlOptions {
  readonly explicitProxy?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly systemProxy?: string | null;
  readonly allowSystemDetect?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly execScutil?: () => string;
}

/**
 * Resolves the upstream HTTP/HTTPS proxy URL using deterministic precedence:
 * explicit option > env vars (`TALARIA_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`) >
 * injected `systemProxy` > OS system proxy detection.
 */
export function resolveUpstreamProxyUrl(options: ResolveUpstreamProxyUrlOptions = {}): string | null {
  if (options.explicitProxy !== undefined) {
    return options.explicitProxy === null ? null : normalizeHttpProxyUrl(options.explicitProxy);
  }

  const env = options.env ?? process.env;
  const envCandidates = [
    env.TALARIA_PROXY,
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
  ];
  for (const candidate of envCandidates) {
    const normalized = normalizeHttpProxyUrl(candidate);
    if (normalized) {
      return normalized;
    }
  }

  const fromSystemArg = normalizeHttpProxyUrl(options.systemProxy);
  if (fromSystemArg) {
    return fromSystemArg;
  }

  if (options.allowSystemDetect !== false) {
    return detectSystemHttpProxy({
      env,
      platform: options.platform,
      execScutil: options.execScutil,
    });
  }

  return null;
}

export interface BuildDaemonProxyEnvOptions {
  readonly allowSystemDetect?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly execScutil?: () => string;
}

/**
 * Produces child-process environment overrides so Node 24's built-in `fetch` and `WebSocket`
 * route external exchange traffic through the active HTTP/HTTPS proxy while keeping loopback direct.
 */
export function buildDaemonProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  systemProxy?: string | null,
  options: BuildDaemonProxyEnvOptions = {},
): Record<string, string> {
  const proxyUrl = resolveUpstreamProxyUrl({
    env: baseEnv,
    systemProxy,
    allowSystemDetect: options.allowSystemDetect,
    platform: options.platform,
    execScutil: options.execScutil,
  });
  if (!proxyUrl) {
    return {};
  }

  const httpProxy =
    normalizeHttpProxyUrl(baseEnv.HTTP_PROXY || baseEnv.http_proxy) ?? proxyUrl;
  const httpsProxy =
    normalizeHttpProxyUrl(baseEnv.HTTPS_PROXY || baseEnv.https_proxy) ?? proxyUrl;

  return {
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: httpProxy,
    HTTPS_PROXY: httpsProxy,
    NO_PROXY: mergeNoProxyList(baseEnv.NO_PROXY || baseEnv.no_proxy),
  };
}

/**
 * Zero-dependency HTTPS tunnel agent using HTTP CONNECT for `ws` / `ccxt.pro` WebSockets.
 */
export class ConnectProxyAgent extends https.Agent {
  readonly proxy: URL;

  constructor(proxyUrl: string) {
    super({ keepAlive: false });
    const normalized = normalizeHttpProxyUrl(proxyUrl);
    if (!normalized) {
      throw new Error(`Invalid HTTP/HTTPS proxy URL: ${proxyUrl}`);
    }
    this.proxy = new URL(normalized);
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const done = (() => {
      let settled = false;
      return (err: Error | null, stream?: Duplex): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (!callback) {
          return;
        }
        if (err) {
          callback(err, undefined as unknown as Duplex);
          return;
        }
        callback(null, stream as Duplex);
      };
    })();

    const targetHost = String(options.host || options.hostname || options.servername || "");
    const rawPort = options.port;
    const targetPort =
      typeof rawPort === "number"
        ? rawPort
        : Number.parseInt(String(rawPort ?? "443"), 10) || 443;

    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (this.proxy.username || this.proxy.password) {
      const credentials = `${decodeURIComponent(this.proxy.username)}:${decodeURIComponent(this.proxy.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }

    const isHttpsProxy = this.proxy.protocol === "https:";
    const proxyPort =
      Number.parseInt(this.proxy.port, 10) || (isHttpsProxy ? 443 : 80);
    const requestFn = isHttpsProxy ? https.request : http.request;

    const req = requestFn({
      host: this.proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
    });

    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? "unknown"}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tlsSocket = tls.connect({
        socket,
        servername: String(options.servername || targetHost),
        rejectUnauthorized: options.rejectUnauthorized !== false,
      });
      done(null, tlsSocket);
    });

    req.once("error", (err) => {
      done(err);
    });

    req.end();
    return null;
  }
}

const ccxtAgentCache = new Map<string, ConnectProxyAgent>();

function getCachedConnectProxyAgent(proxyUrl: string): ConnectProxyAgent {
  const existing = ccxtAgentCache.get(proxyUrl);
  if (existing) {
    return existing;
  }
  const created = new ConnectProxyAgent(proxyUrl);
  ccxtAgentCache.set(proxyUrl, created);
  return created;
}

/**
 * Returns proxy constructor options for ccxt / ccxt.pro exchanges without setting `wsProxy`
 * (which in ccxt triggers a missing `http-proxy-agent` dependency error).
 */
export function buildCcxtProxyOptions(proxyUrl: string | null): Record<string, unknown> {
  const normalized = normalizeHttpProxyUrl(proxyUrl);
  if (!normalized) {
    return {};
  }
  return {
    httpsProxy: normalized,
    agent: getCachedConnectProxyAgent(normalized),
  };
}
