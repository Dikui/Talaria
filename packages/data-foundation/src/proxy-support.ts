import { execFileSync } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";

const DEFAULT_SCUTIL_TIMEOUT_MS = 1_500;
const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const REQUIRED_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;
const MAX_REDIRECT_HOPS = 5;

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

function normalizeParsedProxyUrl(
  raw: string | undefined | null,
  allowedProtocols: ReadonlySet<string>,
): string | null {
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

  if (!allowedProtocols.has(parsed.protocol)) {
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

  // Normalize socks:/socks5h: aliases to socks5: so Node env-proxy and undici accept them uniformly.
  if (parsed.protocol === "socks:" || parsed.protocol === "socks5h:") {
    parsed.protocol = "socks5:";
  }

  const normalized = parsed.toString();
  return normalized.endsWith("/") && parsed.pathname === "/" && !parsed.search && !parsed.hash
    ? normalized.slice(0, -1)
    : normalized;
}

const HTTP_PROXY_PROTOCOLS = new Set(["http:", "https:"]);
const ALL_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks5:", "socks5h:"]);

/**
 * Normalizes an HTTP/HTTPS proxy string into a canonical URL without trailing slash.
 * Returns null for empty values, unsupported schemes (such as socks5), or malformed inputs.
 */
export function normalizeHttpProxyUrl(raw: string | undefined | null): string | null {
  return normalizeParsedProxyUrl(raw, HTTP_PROXY_PROTOCOLS);
}

/**
 * Normalizes an HTTP, HTTPS, or SOCKS5 proxy string into a canonical URL without trailing slash.
 * Normalizes `socks://` and `socks5h://` to `socks5://`.
 */
export function normalizeProxyUrl(raw: string | undefined | null): string | null {
  return normalizeParsedProxyUrl(raw, ALL_PROXY_PROTOCOLS);
}

/** Returns true when a normalized proxy URL uses the SOCKS5 scheme. */
export function isSocksProxyUrl(proxyUrl: string): boolean {
  return proxyUrl.startsWith("socks5://");
}

/**
 * Parses macOS `scutil --proxy` output and extracts an enabled proxy URL.
 * Prefers HTTPS proxy settings over HTTP, and falls back to SOCKS5 when only SOCKS is enabled.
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

  const pickPair = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    scheme: "http" | "socks5",
  ): string | null => {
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
    return normalizeProxyUrl(`${scheme}://${host}:${port}`);
  };

  return (
    pickPair("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http") ??
    pickPair("HTTPEnable", "HTTPProxy", "HTTPPort", "http") ??
    pickPair("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5")
  );
}

/**
 * Parses Electron `session.resolveProxy(...)` PAC response strings such as
 * `"PROXY 127.0.0.1:7897; DIRECT"`, `"HTTPS proxy.local:8443"`, or `"SOCKS5 127.0.0.1:1080"`.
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

    let candidate: string | null = null;
    if (scheme === "PROXY") {
      candidate = `http://${target}`;
    } else if (scheme === "HTTPS") {
      candidate = `https://${target}`;
    } else if (scheme === "SOCKS" || scheme === "SOCKS5") {
      candidate = `socks5://${target}`;
    }
    if (candidate) {
      const normalized = normalizeProxyUrl(candidate);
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

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseNoProxyEntry(rawEntry: string): { readonly host: string; readonly port?: string } | null {
  const trimmed = rawEntry.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed === "*") {
    return { host: "*" };
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx > 1) {
      const host = trimmed.slice(1, closeIdx);
      const rest = trimmed.slice(closeIdx + 1);
      const port = rest.startsWith(":") ? rest.slice(1) : undefined;
      return { host, ...(port ? { port } : {}) };
    }
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    return {
      host: trimmed.slice(0, firstColon),
      port: trimmed.slice(firstColon + 1),
    };
  }
  return { host: trimmed };
}

function extractTargetHostAndPort(urlOrHost: string): { readonly host: string; readonly port: string } | null {
  const trimmed = urlOrHost.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      const host = stripIpv6Brackets(parsed.hostname.toLowerCase());
      const defaultPort =
        parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : "80";
      return { host, port: parsed.port || defaultPort };
    } catch {
      return null;
    }
  }
  const parsed = parseNoProxyEntry(trimmed);
  if (!parsed) {
    return null;
  }
  return { host: parsed.host, port: parsed.port ?? "" };
}

/**
 * Checks whether a target URL or `host[:port]` matches the `NO_PROXY` bypass list.
 * Loopback hosts (`127.0.0.1`, `localhost`, `::1`) are always bypassed.
 */
export function shouldBypassProxy(urlOrHost: string, noProxy?: string): boolean {
  const target = extractTargetHostAndPort(urlOrHost);
  if (!target) {
    return false;
  }
  const host = target.host;
  if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host.endsWith(".localhost")) {
    return true;
  }

  const effectiveNoProxy = mergeNoProxyList(
    noProxy ?? process.env.NO_PROXY ?? process.env.no_proxy,
  );
  for (const rawPart of effectiveNoProxy.split(",")) {
    const entry = parseNoProxyEntry(rawPart);
    if (!entry) {
      continue;
    }
    if (entry.host === "*") {
      return true;
    }
    if (entry.port && target.port && entry.port !== target.port) {
      continue;
    }
    if (entry.port && !target.port) {
      continue;
    }
    const domain = entry.host.startsWith("*.")
      ? entry.host.slice(2)
      : entry.host.startsWith(".")
        ? entry.host.slice(1)
        : entry.host;
    if (!domain) {
      continue;
    }
    if (host === domain || host.endsWith(`.${domain}`)) {
      return true;
    }
  }

  return false;
}

export interface DetectSystemHttpProxyOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly execScutil?: () => string;
  readonly now?: () => number;
  readonly skipCache?: boolean;
}

/**
 * Detects the active system HTTP/HTTPS/SOCKS5 proxy on macOS via `scutil --proxy`.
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
 * Resolves the upstream HTTP/HTTPS/SOCKS5 proxy URL using deterministic precedence:
 * explicit option > env vars (`TALARIA_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`) >
 * injected `systemProxy` > OS system proxy detection.
 */
export function resolveUpstreamProxyUrl(options: ResolveUpstreamProxyUrlOptions = {}): string | null {
  if (options.explicitProxy !== undefined) {
    return options.explicitProxy === null ? null : normalizeProxyUrl(options.explicitProxy);
  }

  const env = options.env ?? process.env;
  const envCandidates = [
    env.TALARIA_PROXY,
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
    env.ALL_PROXY,
    env.all_proxy,
  ];
  for (const candidate of envCandidates) {
    const normalized = normalizeProxyUrl(candidate);
    if (normalized) {
      return normalized;
    }
  }

  if (env.TALARIA_DISABLE_SYSTEM_PROXY === "1") {
    return null;
  }

  const fromSystemArg = normalizeProxyUrl(options.systemProxy);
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
 * route external exchange traffic through the active proxy while keeping loopback direct.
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

  const mergedNoProxy = mergeNoProxyList(
    [baseEnv.NO_PROXY, baseEnv.no_proxy].filter(Boolean).join(",") || undefined,
  );
  const hasAllProxy =
    baseEnv.ALL_PROXY !== undefined && baseEnv.ALL_PROXY.trim().length > 0;

  return {
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ...(baseEnv.http_proxy !== undefined ? { http_proxy: proxyUrl } : {}),
    ...(baseEnv.https_proxy !== undefined ? { https_proxy: proxyUrl } : {}),
    ...(hasAllProxy ? { ALL_PROXY: proxyUrl } : {}),
    ...(baseEnv.all_proxy !== undefined ? { all_proxy: proxyUrl } : {}),
    NO_PROXY: mergedNoProxy,
    ...(baseEnv.no_proxy !== undefined ? { no_proxy: mergedNoProxy } : {}),
  };
}

function createDirectSocket(
  options: https.RequestOptions,
  targetHost: string,
  targetPort: number,
  done: (err: Error | null, stream?: Duplex) => void,
): void {
  if ((options as { readonly protocol?: string }).protocol === "http:") {
    const socket = net.connect({ host: targetHost, port: targetPort });
    const onError = (err: Error): void => {
      socket.destroy();
      done(err);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      done(null, socket);
    });
    return;
  }

  const sni = String(options.servername || targetHost);
  const tlsSocket = tls.connect({
    host: targetHost,
    port: targetPort,
    ...(sni && net.isIP(sni) === 0 ? { servername: sni } : {}),
    rejectUnauthorized: options.rejectUnauthorized !== false,
  });
  done(null, tlsSocket);
}

function wrapTunnelStream(
  socket: net.Socket,
  options: https.RequestOptions,
  targetHost: string,
): Duplex {
  if ((options as { readonly protocol?: string }).protocol === "http:") {
    return socket;
  }
  const sni = String(options.servername || targetHost);
  return tls.connect({
    socket,
    ...(sni && net.isIP(sni) === 0 ? { servername: sni } : {}),
    rejectUnauthorized: options.rejectUnauthorized !== false,
  });
}

function createSettledCallback(
  callback?: (err: Error | null, stream: Duplex) => void,
): (err: Error | null, stream?: Duplex) => void {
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
}

function resolveTargetHostAndPort(options: https.RequestOptions): {
  readonly targetHost: string;
  readonly targetPort: number;
} {
  const targetHost = stripIpv6Brackets(
    String(options.host || options.hostname || options.servername || ""),
  );
  const rawPort = options.port;
  const defaultPort = (options as { readonly protocol?: string }).protocol === "http:" ? 80 : 443;
  const targetPort =
    typeof rawPort === "number"
      ? rawPort
      : Number.parseInt(String(rawPort ?? defaultPort), 10) || defaultPort;
  return { targetHost, targetPort };
}

export interface ProxyTunnelAgentOptions {
  readonly noProxy?: string;
  readonly keepAlive?: boolean;
  readonly keepAliveMsecs?: number;
  readonly maxSockets?: number;
  readonly maxFreeSockets?: number;
  readonly timeout?: number;
}

function buildAgentSocketOptions(options: ProxyTunnelAgentOptions): https.AgentOptions {
  return {
    keepAlive: options.keepAlive ?? false,
    ...(options.keepAliveMsecs !== undefined ? { keepAliveMsecs: options.keepAliveMsecs } : {}),
    ...(options.maxSockets !== undefined ? { maxSockets: options.maxSockets } : {}),
    ...(options.maxFreeSockets !== undefined ? { maxFreeSockets: options.maxFreeSockets } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  };
}

/**
 * Zero-dependency HTTPS tunnel agent using HTTP CONNECT for `ws` / `ccxt.pro` / `https` requests.
 * Honors `NO_PROXY` and always bypasses loopback targets.
 */
export class ConnectProxyAgent extends https.Agent {
  readonly proxy: URL;
  readonly noProxy?: string;

  constructor(proxyUrl: string, options: ProxyTunnelAgentOptions = {}) {
    super(buildAgentSocketOptions(options));
    const normalized = normalizeHttpProxyUrl(proxyUrl);
    if (!normalized) {
      throw new Error(`Invalid HTTP/HTTPS proxy URL: ${proxyUrl}`);
    }
    this.proxy = new URL(normalized);
    this.noProxy = options.noProxy;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const done = createSettledCallback(callback);
    const { targetHost, targetPort } = resolveTargetHostAndPort(options);

    if (shouldBypassProxy(`${targetHost}:${targetPort}`, this.noProxy)) {
      createDirectSocket(options, targetHost, targetPort, done);
      return null;
    }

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
      host: stripIpv6Brackets(this.proxy.hostname),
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
      done(null, wrapTunnelStream(socket, options, targetHost));
    });

    req.once("error", (err) => {
      done(err);
    });

    req.end();
    return null;
  }
}

class SocketByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onEnd);
    socket.once("error", this.onError);
  }

  private wake(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.wake();
  };

  private readonly onEnd = (): void => {
    this.ended = true;
    this.wake();
  };

  private readonly onError = (err: Error): void => {
    this.failure = err;
    this.wake();
  };

  async readExact(byteLength: number): Promise<Buffer> {
    while (this.buffer.length < byteLength) {
      if (this.failure) {
        throw this.failure;
      }
      if (this.ended) {
        throw new Error("SOCKS5 proxy closed connection during handshake");
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
    const out = this.buffer.subarray(0, byteLength);
    this.buffer = this.buffer.subarray(byteLength);
    return out;
  }

  detach(): Buffer {
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("end", this.onEnd);
    this.socket.removeListener("close", this.onEnd);
    this.socket.removeListener("error", this.onError);
    const remaining = this.buffer;
    this.buffer = Buffer.alloc(0);
    return remaining;
  }
}

function encodeSocks5ConnectRequest(targetHost: string, targetPort: number): Buffer {
  const ipKind = net.isIP(targetHost);
  let addrPart: Buffer;
  let atyp: number;
  if (ipKind === 4) {
    atyp = 0x01;
    addrPart = Buffer.from(targetHost.split(".").map((octet) => Number.parseInt(octet, 10)));
  } else if (ipKind === 6) {
    atyp = 0x04;
    const expanded = expandIpv6Bytes(targetHost);
    if (!expanded) {
      throw new Error(`Invalid IPv6 target host for SOCKS5: ${targetHost}`);
    }
    addrPart = expanded;
  } else {
    const hostBytes = Buffer.from(targetHost, "utf8");
    if (hostBytes.length === 0 || hostBytes.length > 255) {
      throw new Error(`Invalid domain host length for SOCKS5: ${targetHost}`);
    }
    atyp = 0x03;
    addrPart = Buffer.concat([Buffer.from([hostBytes.length]), hostBytes]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrPart, portBuf]);
}

function expandIpv6Bytes(ipv6: string): Buffer | null {
  const [headPart, tailPart] = ipv6.split("::");
  if (ipv6.split("::").length > 2) {
    return null;
  }
  const headGroups = headPart ? headPart.split(":") : [];
  const tailGroups = tailPart ? tailPart.split(":") : [];
  const missing = 8 - (headGroups.length + tailGroups.length);
  if (missing < 0) {
    return null;
  }
  const groups = [
    ...headGroups,
    ...Array.from({ length: tailPart !== undefined ? missing : 0 }, () => "0"),
    ...tailGroups,
  ];
  if (groups.length !== 8) {
    return null;
  }
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
      return null;
    }
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

/**
 * Zero-dependency SOCKS5 tunnel agent (RFC 1928 + optional RFC 1929 username/password)
 * for `ws` / `ccxt.pro` / `https` requests.
 */
export class ConnectSocks5ProxyAgent extends https.Agent {
  readonly proxy: URL;
  readonly noProxy?: string;

  constructor(proxyUrl: string, options: ProxyTunnelAgentOptions = {}) {
    super(buildAgentSocketOptions(options));
    const normalized = normalizeProxyUrl(proxyUrl);
    if (!normalized || !isSocksProxyUrl(normalized)) {
      throw new Error(`Invalid SOCKS5 proxy URL: ${proxyUrl}`);
    }
    this.proxy = new URL(normalized);
    this.noProxy = options.noProxy;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const done = createSettledCallback(callback);
    const { targetHost, targetPort } = resolveTargetHostAndPort(options);

    if (shouldBypassProxy(`${targetHost}:${targetPort}`, this.noProxy)) {
      createDirectSocket(options, targetHost, targetPort, done);
      return null;
    }

    const proxyHost = stripIpv6Brackets(this.proxy.hostname);
    const proxyPort = Number.parseInt(this.proxy.port, 10) || 1080;
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    const reader = new SocketByteReader(socket);

    void (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error): void => reject(err);
          socket.once("error", onError);
          socket.once("connect", () => {
            socket.removeListener("error", onError);
            resolve();
          });
        });

        const hasAuth = Boolean(this.proxy.username || this.proxy.password);
        const methods = hasAuth ? [0x00, 0x02] : [0x00];
        socket.write(Buffer.from([0x05, methods.length, ...methods]));

        const selection = await reader.readExact(2);
        if (selection[0] !== 0x05) {
          throw new Error(`Unexpected SOCKS version ${selection[0]}`);
        }
        const chosenMethod = selection[1];
        if (chosenMethod === 0xff) {
          throw new Error("SOCKS5 proxy rejected all authentication methods");
        }
        if (chosenMethod === 0x02) {
          const user = Buffer.from(decodeURIComponent(this.proxy.username), "utf8");
          const pass = Buffer.from(decodeURIComponent(this.proxy.password), "utf8");
          if (user.length > 255 || pass.length > 255) {
            throw new Error("SOCKS5 credentials exceed 255 bytes");
          }
          socket.write(
            Buffer.concat([
              Buffer.from([0x01, user.length]),
              user,
              Buffer.from([pass.length]),
              pass,
            ]),
          );
          const authReply = await reader.readExact(2);
          if (authReply[1] !== 0x00) {
            throw new Error(`SOCKS5 username/password authentication failed (status ${authReply[1]})`);
          }
        } else if (chosenMethod !== 0x00) {
          throw new Error(`Unsupported SOCKS5 auth method ${chosenMethod}`);
        }

        socket.write(encodeSocks5ConnectRequest(targetHost, targetPort));
        const replyHead = await reader.readExact(4);
        if (replyHead[0] !== 0x05) {
          throw new Error(`Unexpected SOCKS5 reply version ${replyHead[0]}`);
        }
        if (replyHead[1] !== 0x00) {
          throw new Error(`SOCKS5 CONNECT failed with reply code ${replyHead[1]}`);
        }

        const atyp = replyHead[3];
        if (atyp === 0x01) {
          await reader.readExact(4 + 2);
        } else if (atyp === 0x04) {
          await reader.readExact(16 + 2);
        } else if (atyp === 0x03) {
          const lenBuf = await reader.readExact(1);
          await reader.readExact(lenBuf[0]! + 2);
        } else {
          throw new Error(`Invalid SOCKS5 reply ATYP ${atyp}`);
        }

        const remainder = reader.detach();
        if (remainder.length > 0) {
          socket.unshift(remainder);
        }
        done(null, wrapTunnelStream(socket, options, targetHost));
      } catch (err) {
        reader.detach();
        socket.destroy();
        done(err instanceof Error ? err : new Error(String(err)));
      }
    })();

    return null;
  }
}

export type ProxyTunnelAgent = ConnectProxyAgent | ConnectSocks5ProxyAgent;

const proxyAgentCache = new Map<string, ProxyTunnelAgent>();
const fetchProxyAgentCache = new Map<string, ProxyTunnelAgent>();

function getCachedProxyTunnelAgent(proxyUrl: string): ProxyTunnelAgent {
  const existing = proxyAgentCache.get(proxyUrl);
  if (existing) {
    return existing;
  }
  const created = isSocksProxyUrl(proxyUrl)
    ? new ConnectSocks5ProxyAgent(proxyUrl)
    : new ConnectProxyAgent(proxyUrl);
  proxyAgentCache.set(proxyUrl, created);
  return created;
}

function getCachedFetchProxyAgent(proxyUrl: string): ProxyTunnelAgent {
  const existing = fetchProxyAgentCache.get(proxyUrl);
  if (existing) {
    return existing;
  }
  const agentOpts: ProxyTunnelAgentOptions = {
    keepAlive: true,
    keepAliveMsecs: 10_000,
    maxSockets: 16,
    maxFreeSockets: 8,
    timeout: 30_000,
  };
  const created = isSocksProxyUrl(proxyUrl)
    ? new ConnectSocks5ProxyAgent(proxyUrl, agentOpts)
    : new ConnectProxyAgent(proxyUrl, agentOpts);
  fetchProxyAgentCache.set(proxyUrl, created);
  return created;
}

/** Destroys pooled proxy agents and clears caches (intended for tests). */
export function destroyCachedProxyAgentsForTests(): void {
  for (const agent of proxyAgentCache.values()) {
    agent.destroy();
  }
  proxyAgentCache.clear();
  for (const agent of fetchProxyAgentCache.values()) {
    agent.destroy();
  }
  fetchProxyAgentCache.clear();
}

export interface BuildCcxtProxyOptionsConfig {
  readonly targetUrl?: string;
  readonly noProxy?: string;
}

/**
 * Returns proxy constructor options for ccxt / ccxt.pro exchanges without setting `wsProxy`
 * or `wsSocksProxy` (which in ccxt trigger missing `*-proxy-agent` dependency errors).
 * Respects `NO_PROXY` when `targetUrl` is supplied.
 */
export function buildCcxtProxyOptions(
  proxyUrl: string | null,
  config: BuildCcxtProxyOptionsConfig = {},
): Record<string, unknown> {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) {
    return {};
  }
  if (config.targetUrl && shouldBypassProxy(config.targetUrl, config.noProxy)) {
    return {};
  }
  const agent = getCachedProxyTunnelAgent(normalized);
  if (isSocksProxyUrl(normalized)) {
    return {
      socksProxy: normalized,
      agent,
    };
  }
  return {
    httpsProxy: normalized,
    agent,
  };
}

interface UndiciModuleLike {
  readonly ProxyAgent: new (url: string) => unknown;
  readonly Agent: new () => unknown;
  readonly WebSocket?: new (url: string, opts?: unknown) => WebSocket;
  readonly ping?: (ws: unknown, payload?: Buffer) => void;
}

const undiciManagedSockets = new WeakSet<object>();
const undiciPongHandlers = new Map<object, () => void>();
let undiciPongSubscribed = false;

function handleUndiciPongMessage(message: unknown): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const ws = (message as { websocket?: unknown }).websocket;
  if (ws && typeof ws === "object") {
    undiciPongHandlers.get(ws)?.();
  }
}

function registerUndiciPongHandler(ws: object, handler: () => void): () => void {
  undiciPongHandlers.set(ws, handler);
  if (!undiciPongSubscribed) {
    diagnosticsChannel.subscribe("undici:websocket:pong", handleUndiciPongMessage);
    undiciPongSubscribed = true;
  }
  return () => {
    undiciPongHandlers.delete(ws);
    if (undiciPongHandlers.size === 0 && undiciPongSubscribed) {
      diagnosticsChannel.unsubscribe("undici:websocket:pong", handleUndiciPongMessage);
      undiciPongSubscribed = false;
    }
  };
}

let cachedUndiciModule: UndiciModuleLike | null | undefined;
let cachedDirectUndiciDispatcher: unknown;
const undiciProxyDispatcherCache = new Map<string, unknown>();

function loadCcxtUndiciModule(): UndiciModuleLike | null {
  if (cachedUndiciModule !== undefined) {
    return cachedUndiciModule;
  }
  try {
    const req = createRequire(import.meta.url);
    const ccxtEntry = req.resolve("ccxt");
    const ccxtRequire = createRequire(ccxtEntry);
    const mod = ccxtRequire("undici") as Partial<UndiciModuleLike>;
    if (typeof mod.ProxyAgent === "function" && typeof mod.Agent === "function") {
      cachedUndiciModule = mod as UndiciModuleLike;
      return cachedUndiciModule;
    }
  } catch {
    // Fallback when undici cannot be resolved from ccxt
  }
  cachedUndiciModule = null;
  return null;
}

function getDirectUndiciDispatcher(): unknown | undefined {
  const mod = loadCcxtUndiciModule();
  if (!mod) {
    return undefined;
  }
  if (!cachedDirectUndiciDispatcher) {
    cachedDirectUndiciDispatcher = new mod.Agent();
  }
  return cachedDirectUndiciDispatcher;
}

function getCachedUndiciProxyDispatcher(proxyUrl: string): unknown | undefined {
  const existing = undiciProxyDispatcherCache.get(proxyUrl);
  if (existing !== undefined) {
    return existing;
  }
  const mod = loadCcxtUndiciModule();
  if (!mod) {
    return undefined;
  }
  const created = new mod.ProxyAgent(proxyUrl);
  undiciProxyDispatcherCache.set(proxyUrl, created);
  return created;
}

export interface ProxiedFetchOptions {
  readonly explicitProxy?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly noProxy?: string;
}

export interface ProxiedFetchInit {
  readonly signal?: AbortSignal;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array;
  readonly redirect?: "follow" | "error" | "manual";
}

function decodeResponseBody(raw: Buffer, contentEncoding: string | undefined): Buffer {
  const encoding = contentEncoding?.trim().toLowerCase();
  if (!encoding || encoding === "identity") {
    return raw;
  }
  if (encoding === "gzip" || encoding === "x-gzip") {
    return zlib.gunzipSync(raw);
  }
  if (encoding === "deflate") {
    return zlib.inflateSync(raw);
  }
  if (encoding === "br") {
    return zlib.brotliDecompressSync(raw);
  }
  return raw;
}

async function performNodeProxiedRequest(
  targetUrl: URL,
  proxyUrl: string,
  init?: ProxiedFetchInit,
  hopsRemaining = MAX_REDIRECT_HOPS,
  reusedSocketRetryAllowed = true,
): Promise<Response> {
  if (init?.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }

  const proxy = new URL(proxyUrl);
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    "accept-encoding": "gzip, deflate, br",
    ...(init?.headers ?? {}),
  };

  let requestOptions: https.RequestOptions;
  let requestFn: typeof http.request;

  if (targetUrl.protocol === "https:") {
    requestFn = https.request;
    requestOptions = {
      protocol: "https:",
      hostname: stripIpv6Brackets(targetUrl.hostname),
      port: targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers,
      agent: getCachedFetchProxyAgent(proxyUrl),
    };
  } else if (isSocksProxyUrl(proxyUrl)) {
    const tunnelAgent = getCachedProxyTunnelAgent(proxyUrl);
    const plainTunnelAgent = new (class extends http.Agent {
      override createConnection(
        opts: http.ClientRequestArgs,
        cb?: (err: Error | null, stream: Duplex) => void,
      ): Duplex | null | undefined {
        return tunnelAgent.createConnection(
          { ...opts, protocol: "http:" } as https.RequestOptions,
          cb as (err: Error | null, stream: Duplex) => void,
        );
      }
    })({ keepAlive: false });
    requestFn = http.request;
    requestOptions = {
      protocol: "http:",
      hostname: stripIpv6Brackets(targetUrl.hostname),
      port: targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers,
      agent: plainTunnelAgent,
    };
  } else {
    // Plain HTTP target over HTTP/HTTPS proxy uses absolute-form proxy request URI.
    const isHttpsProxy = proxy.protocol === "https:";
    const proxyHeaders: Record<string, string> = {
      ...headers,
      Host: targetUrl.host,
    };
    if (proxy.username || proxy.password) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      proxyHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    requestFn = isHttpsProxy ? https.request : http.request;
    requestOptions = {
      hostname: stripIpv6Brackets(proxy.hostname),
      port: Number.parseInt(proxy.port, 10) || (isHttpsProxy ? 443 : 80),
      path: targetUrl.toString(),
      method,
      headers: proxyHeaders,
    };
  }

  let rawResponse: {
    readonly status: number;
    readonly statusText: string;
    readonly headers: Headers;
    readonly body: Buffer;
  };
  try {
    rawResponse = await new Promise<{
      readonly status: number;
      readonly statusText: string;
      readonly headers: Headers;
      readonly body: Buffer;
    }>((resolve, reject) => {
      let settled = false;
      const req = requestFn(requestOptions, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.once("error", (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });
        res.once("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) {
                responseHeaders.append(key, item);
              }
            } else {
              responseHeaders.set(key, value);
            }
          }
          try {
            const decoded = decodeResponseBody(
              Buffer.concat(chunks),
              responseHeaders.get("content-encoding") ?? undefined,
            );
            if (responseHeaders.has("content-encoding")) {
              responseHeaders.delete("content-encoding");
              responseHeaders.delete("content-length");
            }
            resolve({
              status: res.statusCode ?? 200,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
              body: decoded,
            });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });

      const onAbort = (): void => {
        const reason =
          init?.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
        req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
        if (!settled) {
          settled = true;
          cleanup();
          reject(reason);
        }
      };

      const cleanup = (): void => {
        init?.signal?.removeEventListener("abort", onAbort);
      };

      init?.signal?.addEventListener("abort", onAbort, { once: true });

      req.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (
          reusedSocketRetryAllowed &&
          (method === "GET" || method === "HEAD") &&
          req.reusedSocket &&
          !init?.signal?.aborted
        ) {
          const retryErr = new Error("__TALARIA_RETRY_REUSED_SOCKET__");
          (retryErr as { cause?: unknown }).cause = err;
          reject(retryErr);
          return;
        }
        reject(err);
      });

      if (init?.body !== undefined) {
        req.write(init.body);
      }
      req.end();
    });
  } catch (err) {
    if (
      reusedSocketRetryAllowed &&
      err instanceof Error &&
      err.message === "__TALARIA_RETRY_REUSED_SOCKET__" &&
      !init?.signal?.aborted
    ) {
      return performNodeProxiedRequest(targetUrl, proxyUrl, init, hopsRemaining, false);
    }
    throw err;
  }

  if (
    rawResponse.status >= 300 &&
    rawResponse.status < 400 &&
    rawResponse.headers.get("location")
  ) {
    if (init?.redirect === "error") {
      throw new TypeError(`Redirect blocked for ${targetUrl.toString()}`);
    }
    if (init?.redirect !== "manual" && hopsRemaining > 0) {
      const nextUrl = new URL(rawResponse.headers.get("location")!, targetUrl);
      const nextMethod = rawResponse.status === 303 ? "GET" : method;
      return performNodeProxiedRequest(
        nextUrl,
        proxyUrl,
        {
          ...init,
          method: nextMethod,
          ...(nextMethod === "GET" ? { body: undefined } : {}),
        },
        hopsRemaining - 1,
      );
    }
  }

  const nullBodyStatus =
    rawResponse.status === 204 || rawResponse.status === 205 || rawResponse.status === 304;
  return new Response(nullBodyStatus ? null : new Uint8Array(rawResponse.body), {
    status: rawResponse.status,
    statusText: rawResponse.statusText,
    headers: rawResponse.headers,
  });
}

/**
 * Creates a `fetch`-compatible function that routes upstream requests through the resolved
 * HTTP/HTTPS/SOCKS5 proxy while always bypassing loopback & `NO_PROXY` targets.
 */
export function createProxiedFetch(
  options: ProxiedFetchOptions = {},
): (input: string, init?: ProxiedFetchInit) => Promise<Response> {
  return async (input: string, init?: ProxiedFetchInit): Promise<Response> => {
    const env = options.env ?? process.env;
    const noProxy = mergeNoProxyList(options.noProxy ?? env.NO_PROXY ?? env.no_proxy);
    const proxyUrl = resolveUpstreamProxyUrl({
      explicitProxy: options.explicitProxy,
      env,
    });

    if (!proxyUrl || shouldBypassProxy(input, noProxy)) {
      if (options.explicitProxy === null || shouldBypassProxy(input, noProxy)) {
        const directDispatcher = getDirectUndiciDispatcher();
        if (directDispatcher) {
          return fetch(input, {
            ...init,
            dispatcher: directDispatcher,
          } as Parameters<typeof fetch>[1]);
        }
      }
      return fetch(input, init as Parameters<typeof fetch>[1]);
    }

    const parsedTarget = new URL(input);
    return performNodeProxiedRequest(parsedTarget, proxyUrl, init);
  };
}

export interface ProxiedWebSocketOptions {
  readonly explicitProxy?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly noProxy?: string;
}

export const DEFAULT_WS_PING_INTERVAL_MS = 10_000;
export const DEFAULT_WS_PONG_TIMEOUT_MS = 5_000;

export interface KeepaliveWebSocketTarget {
  readonly readyState?: number;
  addEventListener?(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  removeEventListener?(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  on?(event: "pong", listener: (data?: unknown) => void): void;
  off?(event: "pong", listener: (data?: unknown) => void): void;
  removeListener?(event: "pong", listener: (data?: unknown) => void): void;
  ping?(data?: unknown): void;
  terminate?(): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketKeepaliveOptions {
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly onPong?: () => void;
  readonly onTimeout: (error: Error) => void;
}

export interface WebSocketKeepaliveHandle {
  readonly start: () => void;
  readonly dispose: () => void;
}

/**
 * Attaches active RFC 6455 Ping/Pong keepalive probing to either a `ws`-compatible socket
 * (`.ping()` + `.on("pong")` / `addEventListener("pong")`) or an `undici.WebSocket`
 * created by `createProxiedWebSocket` (`undici.ping` + `diagnostics_channel("undici:websocket:pong")`).
 */
export function attachWebSocketKeepalive(
  socket: KeepaliveWebSocketTarget,
  options: WebSocketKeepaliveOptions,
): WebSocketKeepaliveHandle {
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS;
  if (pingIntervalMs <= 0 || pongTimeoutMs <= 0) {
    return { start: () => {}, dispose: () => {} };
  }

  const hasNativePing = typeof socket.ping === "function";
  const undiciMod = hasNativePing ? null : loadCcxtUndiciModule();
  const isUndiciPingable =
    !hasNativePing &&
    undiciManagedSockets.has(socket) &&
    typeof undiciMod?.ping === "function";

  if (!hasNativePing && !isUndiciPingable) {
    return { start: () => {}, dispose: () => {} };
  }

  let started = false;
  let disposed = false;
  let awaitingPong = false;
  let pingSeq = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let detachPong: (() => void) | null = null;

  const clearTimers = (): void => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    awaitingPong = false;
    clearTimers();
    const cleanup = detachPong;
    detachPong = null;
    cleanup?.();
  };

  const handlePong = (): void => {
    if (disposed) {
      return;
    }
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    awaitingPong = false;
    options.onPong?.();
  };

  const sendPing = (payload: Buffer): void => {
    if (hasNativePing) {
      socket.ping!(payload);
      return;
    }
    undiciMod!.ping!(socket, payload);
  };

  const start = (): void => {
    if (started || disposed) {
      return;
    }
    started = true;

    if (hasNativePing) {
      if (typeof socket.on === "function") {
        socket.on("pong", handlePong);
        detachPong = () => {
          if (typeof socket.off === "function") {
            socket.off("pong", handlePong);
          } else {
            socket.removeListener?.("pong", handlePong);
          }
        };
      } else if (typeof socket.addEventListener === "function") {
        const add = socket.addEventListener.bind(socket) as unknown as (
          type: string,
          listener: (event: unknown) => void,
        ) => void;
        add("pong", handlePong);
        detachPong = () => {
          const remove = socket.removeEventListener?.bind(socket) as
            | ((type: string, listener: (event: unknown) => void) => void)
            | undefined;
          remove?.("pong", handlePong);
        };
      }
    } else {
      detachPong = registerUndiciPongHandler(socket, handlePong);
    }

    pingTimer = setInterval(() => {
      if (disposed || awaitingPong) {
        return;
      }
      if (socket.readyState !== undefined && socket.readyState !== 1) {
        return;
      }
      pingSeq += 1;
      const payload = Buffer.from(`hb-${pingSeq}`);
      awaitingPong = true;
      pongTimer = setTimeout(() => {
        if (disposed || !awaitingPong) {
          return;
        }
        awaitingPong = false;
        const err = new Error(`WebSocket pong timeout after ${pongTimeoutMs}ms`);
        dispose();
        options.onTimeout(err);
      }, pongTimeoutMs);
      pongTimer.unref?.();
      try {
        sendPing(payload);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        dispose();
        options.onTimeout(err);
      }
    }, pingIntervalMs);
    pingTimer.unref?.();
  };

  return { start, dispose };
}

/**
 * Creates a standard WebSocket connection that obeys explicit/env/system proxy configuration
 * and bypasses loopback and `NO_PROXY` hosts.
 */
export function createProxiedWebSocket(
  wsUrl: string,
  options: ProxiedWebSocketOptions = {},
): WebSocket {
  const env = options.env ?? process.env;
  const noProxy = mergeNoProxyList(options.noProxy ?? env.NO_PROXY ?? env.no_proxy);
  const proxyUrl = resolveUpstreamProxyUrl({
    explicitProxy: options.explicitProxy,
    env,
  });
  const undiciMod = loadCcxtUndiciModule();
  const WsCtor = undiciMod?.WebSocket ?? WebSocket;
  const trackSocket = (sock: WebSocket): WebSocket => {
    if (undiciMod?.WebSocket && WsCtor === undiciMod.WebSocket) {
      undiciManagedSockets.add(sock);
    }
    return sock;
  };

  if (!proxyUrl || shouldBypassProxy(wsUrl, noProxy)) {
    if (options.explicitProxy === null || shouldBypassProxy(wsUrl, noProxy)) {
      const directDispatcher = getDirectUndiciDispatcher();
      if (directDispatcher) {
        return trackSocket(
          new (WsCtor as unknown as new (url: string, opts: unknown) => WebSocket)(wsUrl, {
            dispatcher: directDispatcher,
          }),
        );
      }
    }
    return trackSocket(new WsCtor(wsUrl));
  }

  const dispatcher = getCachedUndiciProxyDispatcher(proxyUrl);
  if (dispatcher) {
    return trackSocket(
      new (WsCtor as unknown as new (url: string, opts: unknown) => WebSocket)(wsUrl, {
        dispatcher,
      }),
    );
  }
  return trackSocket(new WsCtor(wsUrl));
}

export function isRestResetOrTimeout(error: unknown): boolean {
  const isReset = (e: unknown) =>
    e instanceof Error && "code" in e && e.code === "ECONNRESET";
  return error instanceof Error &&
    (error.name === "TimeoutError" || isReset(error) || isReset(error.cause));
}

export const DEFAULT_UPSTREAM_REST_TIMEOUT_MS = 5_000;
export const DEFAULT_BATCH_REST_TIMEOUT_MS = 15_000;

/**
 * Runs an async request callback with an explicit timeout combined with an optional caller AbortSignal.
 * Rejects immediately upon timeout or external abort even if the underlying transport ignores `signal`.
 */
export async function runWithRequestTimeout<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw externalSignal.reason instanceof Error
      ? externalSignal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = (): void => {
    controller.abort(
      externalSignal?.reason ?? new DOMException("The operation was aborted.", "AbortError"),
    );
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  if (hasTimeout) {
    timer = setTimeout(() => {
      controller.abort(
        new DOMException(`Upstream request timed out after ${timeoutMs}ms`, "TimeoutError"),
      );
    }, timeoutMs);
    timer.unref?.();
  }

  try {
    const signal = controller.signal;
    const resultPromise = fn(signal);
    if (!hasTimeout && !externalSignal) {
      return await resultPromise;
    }
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        void resultPromise.catch(() => {});
        const reason = signal.reason;
        reject(
          reason instanceof Error
            ? reason
            : new DOMException("The operation was aborted.", "AbortError"),
        );
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      resultPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
