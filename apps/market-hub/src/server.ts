import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import {
  ExchangeAccessBlockedError,
  HUB_API_PATHS,
  HUB_PING_INTERVAL_MS,
  HUB_PONG_TIMEOUT_MS,
  HUB_RETENTION_MS,
  HUB_WS_PATH,
  HubClientFrameSchema,
  RateLimitCooldownError,
  deriveCoverageFromBars,
  extractRetryUntilTsFromError,
  extractVenueFromInstrumentId,
  parseExchangeAccessBlockedStatus,
  parseHubChannel,
  parseRateLimitErrorInfo,
  type HubBarsResponse,
  type HubDerivativesResponse,
  type HubHealthResponse,
  type HubInstrumentsResponse,
  type HubServerFrame,
  type HubTickersResponse,
  type HubVenueHealth,
  type MarketFeed,
  type ParsedHubChannel,
} from "@talaria/data-foundation/feeds";
import { SystemHealthMonitor } from "@talaria/health";
import {
  DerivativeKindSchema,
  TimeframeSchema,
  type DerivativeKind,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type Timeframe,
} from "@talaria/types";
import { MarketHubCollector } from "./collector.js";
import type { HubCollectorConfig, HubConfig } from "./config.js";
import { RingBufferStore, type BufferedHubEvent } from "./ring-buffer-store.js";
import { FixedWindowRateLimiter, ShortTtlCache } from "./ttl-cache.js";

const MAX_BARS_LIMIT = 1_500;
const MAX_DERIVATIVES_LIMIT = 1_500;
const MAX_WS_PAYLOAD_BYTES = 256 * 1_024;

class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(statusCode: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
    if (retryAfterSec !== undefined) {
      this.retryAfterSec = retryAfterSec;
    }
  }
}

interface WsClientSession {
  readonly ws: WebSocket;
  readonly subscriptions: Set<string>;
  readonly lastTickerBatches: Map<string, ReadonlyMap<string, MarketTickerSnapshot>>;
  lastHealthSignature?: string;
  replaying: boolean;
  replayTargetSeq: number;
  lastEmittedReplaySeq: number;
  pendingLiveQueue: HubServerFrame[];
  awaitingPong: boolean;
  pingTimer: ReturnType<typeof setInterval> | null;
  pongTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

export interface MarketHubServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly authToken: string;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly retentionMs?: number;
  readonly maxMemoryEvents?: number;
  readonly maxReplayChunkSize?: number;
  readonly maxPendingQueueSize?: number;
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly pruneIntervalMs?: number;
  readonly barsCacheTtlMs?: number;
  readonly derivativesCacheTtlMs?: number;
  readonly tickersCacheTtlMs?: number;
  readonly instrumentsCacheTtlMs?: number;
  readonly maxHttpRequestsPerMinute?: number;
  readonly venues?: readonly string[];
  readonly instruments?: readonly Instrument[];
  readonly collectorConfig?: HubCollectorConfig;
  readonly feed?: MarketFeed;
  readonly venueFeeds?: Readonly<Record<string, MarketFeed>>;
  readonly healthMonitor?: SystemHealthMonitor;
  readonly now?: () => number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
}

export interface StartedMarketHubServer {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly hubBootId: string;
  readonly store: RingBufferStore;
  readonly collector: MarketHubCollector;
  readonly healthMonitor: SystemHealthMonitor;
  readonly close: () => Promise<void>;
}

function tokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(payload);
}

function parseOptionalNonNegativeInt(raw: string | null, name: string): number | undefined {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HttpError(400, "BAD_REQUEST", `Query parameter '${name}' must be a non-negative integer`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(400, "BAD_REQUEST", `Query parameter '${name}' is out of range`);
  }
  return parsed;
}

function parseOptionalPositiveInt(
  raw: string | null,
  name: string,
  max: number,
): number | undefined {
  const value = parseOptionalNonNegativeInt(raw, name);
  if (value === undefined) {
    return undefined;
  }
  if (value < 1) {
    throw new HttpError(400, "BAD_REQUEST", `Query parameter '${name}' must be >= 1`);
  }
  return Math.min(value, max);
}

function parseRequiredParam(url: URL, name: string): string {
  const value = url.searchParams.get(name)?.trim();
  if (!value) {
    throw new HttpError(400, "BAD_REQUEST", `Query parameter '${name}' is required`);
  }
  return value;
}

function parseDerivativeKinds(url: URL): DerivativeKind[] {
  const rawList: string[] = [];
  const commaParam = url.searchParams.get("kinds");
  if (commaParam && commaParam.trim().length > 0) {
    for (const part of commaParam.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        rawList.push(trimmed);
      }
    }
  }
  for (const single of url.searchParams.getAll("kind")) {
    const trimmed = single.trim();
    if (trimmed.length > 0) {
      rawList.push(trimmed);
    }
  }
  if (rawList.length === 0) {
    return ["funding_rate", "mark_price", "index_price"];
  }
  const unique = new Set<DerivativeKind>();
  for (const raw of rawList) {
    const parsed = DerivativeKindSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, "BAD_REQUEST", `Invalid derivative kind: ${raw}`);
    }
    unique.add(parsed.data);
  }
  return [...unique];
}

function mapUpstreamErrorToHttp(err: unknown, nowTs: number): HttpError {
  const message = err instanceof Error ? err.message : String(err);
  const accessStatus = parseExchangeAccessBlockedStatus(err);
  if (accessStatus !== null || err instanceof ExchangeAccessBlockedError) {
    const code = accessStatus === 451 ? "EXCHANGE_GEO_BLOCKED" : "EXCHANGE_ACCESS_FORBIDDEN";
    return new HttpError(accessStatus === 451 ? 451 : 403, code, message);
  }
  const rateInfo = parseRateLimitErrorInfo(err, nowTs);
  if (rateInfo || err instanceof RateLimitCooldownError) {
    const retryUntilTs = extractRetryUntilTsFromError(err, nowTs) ?? rateInfo?.retryUntilTs;
    const retryAfterSec =
      retryUntilTs !== undefined && retryUntilTs > nowTs
        ? Math.ceil((retryUntilTs - nowTs) / 1_000)
        : 60;
    return new HttpError(429, rateInfo?.code ?? "RATE_LIMIT_EXCEEDED", message, retryAfterSec);
  }
  return new HttpError(502, "UPSTREAM_ERROR", message);
}

function buildConfigOptions(config: HubConfig): MarketHubServerOptions {
  return {
    host: config.host,
    port: config.port,
    authToken: config.authToken,
    dataDir: config.dataDir,
    retentionMs: config.retentionHours * 60 * 60 * 1_000,
    maxMemoryEvents: config.maxMemoryEvents,
    maxReplayChunkSize: config.maxReplayChunkSize,
    maxPendingQueueSize: config.maxPendingQueueSize,
    pingIntervalMs: config.pingIntervalMs,
    pongTimeoutMs: config.pongTimeoutMs,
    pruneIntervalMs: config.pruneIntervalMs,
    barsCacheTtlMs: config.barsCacheTtlMs,
    derivativesCacheTtlMs: config.derivativesCacheTtlMs,
    tickersCacheTtlMs: config.tickersCacheTtlMs,
    instrumentsCacheTtlMs: config.instrumentsCacheTtlMs,
    maxHttpRequestsPerMinute: config.maxHttpRequestsPerMinute,
    venues: config.venues,
    collectorConfig: config.collector,
  };
}

/**
 * Single-process Cloud Market Data Hub server exposing Bearer-authenticated HTTP
 * discovery/backfill endpoints and a multiplexed WSS `/ws/stream` with ordered
 * `(hubBootId, seq)` replay and active RFC 6455 Ping/Pong keepalive.
 */
export class MarketHubServer {
  private readonly host: string;
  private readonly port: number;
  private readonly expectedTokenDigest: Buffer;
  private readonly now: () => number;
  private readonly maxReplayChunkSize: number;
  private readonly maxPendingQueueSize: number;
  private readonly pingIntervalMs: number;
  private readonly pongWaitMs: number;
  private readonly pruneIntervalMs: number;
  private readonly barsCacheTtlMs: number;
  private readonly derivativesCacheTtlMs: number;
  private readonly tickersCacheTtlMs: number;
  private readonly instrumentsCacheTtlMs: number;

  private readonly store: RingBufferStore;
  private readonly ownsHealthMonitor: boolean;
  private readonly healthMonitor: SystemHealthMonitor;
  private readonly collector: MarketHubCollector;
  private readonly cache: ShortTtlCache;
  private readonly rateLimiter: FixedWindowRateLimiter;
  private readonly clients = new Set<WsClientSession>();

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private startedTs = 0;
  private closed = false;

  constructor(options: MarketHubServerOptions) {
    if (!options.authToken || options.authToken.trim().length === 0) {
      throw new Error("MarketHubServer requires a non-empty authToken");
    }
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 8787;
    this.expectedTokenDigest = tokenDigest(options.authToken.trim());
    this.now = options.now ?? (() => Date.now());
    this.maxReplayChunkSize = Math.max(1, options.maxReplayChunkSize ?? 256);
    this.maxPendingQueueSize = Math.max(64, options.maxPendingQueueSize ?? 10_000);
    this.pingIntervalMs = Math.max(50, options.pingIntervalMs ?? HUB_PING_INTERVAL_MS);
    // pongTimeoutMs is the wait duration after sending a Ping frame.
    this.pongWaitMs = Math.max(50, options.pongTimeoutMs ?? HUB_PONG_TIMEOUT_MS);
    this.pruneIntervalMs = Math.max(1_000, options.pruneIntervalMs ?? 60_000);
    this.barsCacheTtlMs = Math.max(0, options.barsCacheTtlMs ?? 2_000);
    this.derivativesCacheTtlMs = Math.max(0, options.derivativesCacheTtlMs ?? 3_000);
    this.tickersCacheTtlMs = Math.max(0, options.tickersCacheTtlMs ?? 3_000);
    this.instrumentsCacheTtlMs = Math.max(0, options.instrumentsCacheTtlMs ?? 60_000);

    const dbPath =
      options.dbPath ??
      path.join(path.resolve(options.dataDir ?? "./data/market-hub"), "hub-buffer.sqlite");
    this.store = new RingBufferStore({
      dbPath,
      retentionMs: options.retentionMs ?? HUB_RETENTION_MS,
      maxMemoryEvents: options.maxMemoryEvents ?? 50_000,
      now: this.now,
    });
    this.ownsHealthMonitor = !options.healthMonitor;
    this.healthMonitor =
      options.healthMonitor ?? new SystemHealthMonitor({ dbPath: ":memory:", now: this.now });
    this.cache = new ShortTtlCache({ now: this.now });
    this.rateLimiter = new FixedWindowRateLimiter({
      maxPerWindow: options.maxHttpRequestsPerMinute ?? 600,
      now: this.now,
    });

    this.collector = new MarketHubCollector({
      ...(options.feed ? { feed: options.feed } : {}),
      ...(options.venueFeeds ? { venueFeeds: options.venueFeeds } : {}),
      ...(options.venues ? { venues: options.venues } : {}),
      ...(options.instruments ? { instruments: options.instruments } : {}),
      ...(options.collectorConfig ? { collectorConfig: options.collectorConfig } : {}),
      instrumentsCacheTtlMs: this.instrumentsCacheTtlMs,
      healthMonitor: this.healthMonitor,
      now: this.now,
      ...(options.reconnectBaseMs !== undefined ? { reconnectBaseMs: options.reconnectBaseMs } : {}),
      ...(options.reconnectMaxMs !== undefined ? { reconnectMaxMs: options.reconnectMaxMs } : {}),
      callbacks: {
        onPersistableEvent: (event) => {
          if (this.closed) return;
          const record = this.store.append(event);
          this.broadcastReplayableEvent(record);
        },
        onEphemeralEvent: (event) => {
          if (this.closed) return;
          this.broadcastEphemeralEvent(event);
        },
        onTickerSnapshots: (event) => {
          if (this.closed) return;
          this.store.recordLatestTickers(event.venue, event.snapshots);
          this.broadcastEphemeralEvent({
            channel: event.channel,
            tsAvailable: event.tsAvailable,
            payload: event.snapshots,
          });
        },
        onHealthChange: (venues) => {
          if (this.closed) return;
          this.broadcastHealth(venues);
        },
      },
    });
  }

  static fromConfig(
    config: HubConfig,
    overrides?: Partial<MarketHubServerOptions>,
  ): MarketHubServer {
    return new MarketHubServer({
      ...buildConfigOptions(config),
      ...overrides,
    });
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const token = extractBearerToken(req);
    if (!token) {
      return false;
    }
    const candidateDigest = tokenDigest(token);
    return timingSafeEqual(this.expectedTokenDigest, candidateDigest);
  }

  async start(): Promise<StartedMarketHubServer> {
    if (this.httpServer) {
      throw new Error("MarketHubServer is already started");
    }
    this.startedTs = this.now();
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      perMessageDeflate: {
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
        threshold: 1_024,
        zlibDeflateOptions: { level: 3 },
        concurrencyLimit: 2,
      },
    });
    this.wss = wss;

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.httpServer = server;

    server.on("upgrade", (req, socket, head) => {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      if (url.pathname !== HUB_WS_PATH) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      if (!this.isAuthorized(req)) {
        const body = JSON.stringify({
          error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
        });
        socket.write(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachClient(ws);
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          reject(err);
        };
        server.once("error", onError);
        server.listen(this.port, this.host, () => {
          server.off("error", onError);
          resolve();
        });
      });
    } catch (err) {
      this.httpServer = null;
      this.wss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      throw err;
    }

    const address = server.address();
    if (!address || typeof address === "string") {
      this.httpServer = null;
      this.wss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      throw new Error("MarketHubServer failed to resolve bound TCP port");
    }

    this.collector.startPinnedStreams();

    this.pruneTimer = setInterval(() => {
      if (!this.closed) {
        this.store.prune(this.now());
      }
    }, this.pruneIntervalMs);
    this.pruneTimer.unref?.();
    const boundHost = address.address === "::" || address.address === "0.0.0.0" ? "127.0.0.1" : address.address;
    const baseUrl = `http://${boundHost}:${address.port}`;
    const wsUrl = `ws://${boundHost}:${address.port}${HUB_WS_PATH}`;

    return {
      host: address.address,
      port: address.port,
      baseUrl,
      wsUrl,
      hubBootId: this.store.hubBootId,
      store: this.store,
      collector: this.collector,
      healthMonitor: this.healthMonitor,
      close: () => this.close(),
    };
  }

  private attachClient(ws: WebSocket): void {
    const session: WsClientSession = {
      ws,
      subscriptions: new Set(),
      lastTickerBatches: new Map(),
      replaying: false,
      replayTargetSeq: 0,
      lastEmittedReplaySeq: 0,
      pendingLiveQueue: [],
      awaitingPong: false,
      pingTimer: null,
      pongTimer: null,
      closed: false,
    };
    this.clients.add(session);

    const startPingLoop = (): void => {
      session.pingTimer = setInterval(() => {
        if (session.closed || ws.readyState !== WebSocket.OPEN) {
          return;
        }
        if (session.awaitingPong) {
          return;
        }
        session.awaitingPong = true;
        try {
          ws.ping();
        } catch {
          ws.terminate();
          return;
        }
        session.pongTimer = setTimeout(() => {
          if (session.awaitingPong && !session.closed) {
            ws.terminate();
          }
        }, this.pongWaitMs);
        session.pongTimer.unref?.();
      }, this.pingIntervalMs);
      session.pingTimer.unref?.();
    };

    ws.on("pong", () => {
      session.awaitingPong = false;
      if (session.pongTimer) {
        clearTimeout(session.pongTimer);
        session.pongTimer = null;
      }
    });

    ws.on("message", (data) => {
      this.handleClientMessage(session, data);
    });

    const cleanup = (): void => {
      if (session.closed) {
        return;
      }
      session.closed = true;
      if (session.pingTimer) {
        clearInterval(session.pingTimer);
        session.pingTimer = null;
      }
      if (session.pongTimer) {
        clearTimeout(session.pongTimer);
        session.pongTimer = null;
      }
      this.clients.delete(session);
      for (const ch of session.subscriptions) {
        this.collector.releaseChannel(ch);
      }
      session.subscriptions.clear();
      session.lastTickerBatches.clear();
      session.pendingLiveQueue.length = 0;
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    this.sendFrame(session, {
      type: "welcome",
      hubBootId: this.store.hubBootId,
      headSeq: this.store.headSeq,
    });
    this.sendFrame(session, {
      type: "health",
      venues: this.collector.getVenueHealthMap(),
    });
    startPingLoop();
  }

  private handleClientMessage(session: WsClientSession, rawData: unknown): void {
    let rawJson: unknown;
    try {
      const text =
        typeof rawData === "string"
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : Array.isArray(rawData)
              ? Buffer.concat(rawData).toString("utf8")
              : Buffer.from(rawData as ArrayBuffer).toString("utf8");
      rawJson = JSON.parse(text);
    } catch {
      this.sendFrame(session, {
        type: "error",
        code: "INVALID_JSON",
        message: "Client frame must be valid JSON",
      });
      return;
    }

    const parsedFrame = HubClientFrameSchema.safeParse(rawJson);
    if (!parsedFrame.success) {
      this.sendFrame(session, {
        type: "error",
        code: "INVALID_FRAME",
        message: parsedFrame.error.issues[0]?.message ?? "Invalid HubClientFrame",
      });
      return;
    }

    const frame = parsedFrame.data;
    if (frame.type === "subscribe") {
      const validChannels = this.validateChannels(session, frame.channels);
      if (!validChannels) {
        return;
      }
      for (const ch of validChannels) {
        if (!session.subscriptions.has(ch.channel)) {
          session.subscriptions.add(ch.channel);
          session.lastHealthSignature = undefined;
          this.collector.retainChannel(ch);
        }
      }
      return;
    }

    if (frame.type === "unsubscribe") {
      for (const rawCh of frame.channels) {
        const parsed = parseHubChannel(rawCh);
        const key = parsed ? parsed.channel : rawCh.trim();
        if (session.subscriptions.delete(key)) {
          session.lastTickerBatches.delete(key);
          this.collector.releaseChannel(key);
        }
      }
      return;
    }

    if (session.replaying) {
      this.sendFrame(session, {
        type: "error",
        code: "REPLAY_IN_PROGRESS",
        message: "Another resume replay is already running on this connection",
      });
      return;
    }

    const validChannels = this.validateChannels(session, frame.channels);
    if (!validChannels) {
      return;
    }

    const check = this.store.checkResume(frame.hubBootId, frame.lastSeq);
    if (!check.ok) {
      this.sendFrame(session, {
        type: "resume_reset",
        reason: check.reason,
        hubBootId: check.hubBootId,
        headSeq: check.headSeq,
      });
      return;
    }

    for (const ch of validChannels) {
      session.lastTickerBatches.delete(ch.channel);
      session.lastHealthSignature = undefined;
      if (!session.subscriptions.has(ch.channel)) {
        session.subscriptions.add(ch.channel);
        this.collector.retainChannel(ch);
      }
    }

    const replayChannels = new Set(validChannels.map((c) => c.channel));
    const replayTargetSeq = this.store.headSeq;
    const fromSeq = frame.lastSeq + 1;
    session.replaying = true;
    session.replayTargetSeq = replayTargetSeq;
    session.lastEmittedReplaySeq = frame.lastSeq;
    session.pendingLiveQueue = [];

    this.sendFrame(session, {
      type: "replay_start",
      hubBootId: this.store.hubBootId,
      fromSeq,
      toSeq: replayTargetSeq,
    });

    this.runChunkedReplay(session, replayChannels, fromSeq, replayTargetSeq);
  }

  private runChunkedReplay(
    session: WsClientSession,
    replayChannels: ReadonlySet<string>,
    startSeq: number,
    targetSeq: number,
  ): void {
    let cursor = startSeq;

    const pump = (): void => {
      if (session.closed || this.closed || session.ws.readyState !== WebSocket.OPEN) {
        session.replaying = false;
        session.pendingLiveQueue.length = 0;
        return;
      }

      if (cursor <= targetSeq && replayChannels.size > 0) {
        if (this.store.evictedThroughSeq >= cursor) {
          session.pendingLiveQueue.length = 0;
          session.replaying = false;
          this.sendFrame(session, {
            type: "resume_reset",
            reason: "seq_evicted",
            hubBootId: this.store.hubBootId,
            headSeq: this.store.headSeq,
          });
          return;
        }
        const chunkEnd = Math.min(targetSeq, cursor + this.maxReplayChunkSize - 1);
        const events = this.store.queryRange(cursor, chunkEnd, replayChannels);
        for (const ev of events) {
          if (session.closed || session.ws.readyState !== WebSocket.OPEN) {
            break;
          }
          if (!session.subscriptions.has(ev.channel) || ev.seq <= session.lastEmittedReplaySeq) {
            continue;
          }
          this.sendFrame(session, {
            type: "event",
            seq: ev.seq,
            channel: ev.channel,
            tsAvailable: ev.tsAvailable,
            payload: ev.payload,
          });
          session.lastEmittedReplaySeq = ev.seq;
        }
        cursor = chunkEnd + 1;
        if (cursor <= targetSeq) {
          setImmediate(pump);
          return;
        }
      }

      this.sendFrame(session, {
        type: "replay_complete",
        hubBootId: this.store.hubBootId,
        headSeq: targetSeq,
      });

      const queued = session.pendingLiveQueue;
      session.pendingLiveQueue = [];
      session.replaying = false;

      for (const frame of queued) {
        if (session.closed || session.ws.readyState !== WebSocket.OPEN) {
          break;
        }
        if (frame.type === "event") {
          if (!session.subscriptions.has(frame.channel)) {
            continue;
          }
          if (frame.replayable !== false) {
            if (frame.seq <= session.lastEmittedReplaySeq) {
              continue;
            }
            session.lastEmittedReplaySeq = frame.seq;
          }
        }
        this.sendFrame(session, frame);
      }
    };

    setImmediate(pump);
  }

  private validateChannels(
    session: WsClientSession,
    rawChannels: readonly string[],
  ): ParsedHubChannel[] | null {
    const out: ParsedHubChannel[] = [];
    for (const raw of rawChannels) {
      const parsed = parseHubChannel(raw);
      if (!parsed) {
        this.sendFrame(session, {
          type: "error",
          code: "INVALID_CHANNEL",
          message: `Malformed channel specifier: ${raw}`,
        });
        return null;
      }
      if (!this.collector.hasVenue(parsed.venue)) {
        this.sendFrame(session, {
          type: "error",
          code: "UNSUPPORTED_VENUE",
          message: `Venue '${parsed.venue}' is not enabled on this Hub`,
        });
        return null;
      }
      out.push(parsed);
    }
    return out;
  }

  private broadcastReplayableEvent(record: BufferedHubEvent): void {
    const frame: HubServerFrame = {
      type: "event",
      seq: record.seq,
      channel: record.channel,
      tsAvailable: record.tsAvailable,
      payload: record.payload,
    };
    for (const session of this.clients) {
      if (session.closed || !session.subscriptions.has(record.channel)) {
        continue;
      }
      if (session.replaying) {
        this.enqueueLiveFrame(session, frame);
        continue;
      }
      if (record.seq <= session.lastEmittedReplaySeq) {
        continue;
      }
      session.lastEmittedReplaySeq = record.seq;
      this.sendFrame(session, frame);
    }
  }

  private broadcastEphemeralEvent(event: {
    readonly channel: string;
    readonly tsAvailable: number;
    readonly payload: MarketTickEvent | readonly MarketTickerSnapshot[];
  }): void {
    const frame: HubServerFrame = {
      type: "event",
      seq: 0,
      channel: event.channel,
      tsAvailable: event.tsAvailable,
      payload: event.payload,
      replayable: false,
    };
    for (const session of this.clients) {
      if (session.closed || !session.subscriptions.has(event.channel)) {
        continue;
      }
      if (session.replaying) {
        this.enqueueLiveFrame(session, frame);
        continue;
      }
      this.sendFrame(session, frame);
    }
  }

  private broadcastHealth(venues: Record<string, HubVenueHealth>): void {
    const frame: HubServerFrame = {
      type: "health",
      venues,
    };
    for (const session of this.clients) {
      if (session.closed) {
        continue;
      }
      if (session.replaying) {
        this.enqueueLiveFrame(session, frame);
        continue;
      }
      this.sendFrame(session, frame);
    }
  }

  private enqueueLiveFrame(session: WsClientSession, frame: HubServerFrame): void {
    if (session.pendingLiveQueue.length >= this.maxPendingQueueSize) {
      this.sendFrame(session, {
        type: "error",
        code: "SLOW_CONSUMER",
        message: "Live replay handoff queue exceeded limit; reconnect and resume",
      });
      session.ws.close(1008, "Slow consumer");
      return;
    }
    session.pendingLiveQueue.push(frame);
  }

  private sendTickerBatch(
    session: WsClientSession,
    frame: Extract<HubServerFrame, { type: "event" }>,
    snapshots: readonly MarketTickerSnapshot[],
  ): void {
    // Each socket needs its own first batch. Only advance its baseline at send time:
    // live events queued during replay can be discarded on a resume reset.
    const previous = session.lastTickerBatches.get(frame.channel);
    const next = new Map<string, MarketTickerSnapshot>();
    const updates: MarketTickerSnapshot[] = [];
    for (const row of snapshots) {
      const prior = next.get(row.instrumentId) ?? previous?.get(row.instrumentId);
      next.set(row.instrumentId, row);
      if (!prior || prior.tsAvailable !== row.tsAvailable || !isDeepStrictEqual(prior, row)) {
        updates.push(row);
      }
    }
    if (updates.length > 0) {
      session.ws.send(JSON.stringify({ ...frame, payload: updates }), { compress: true });
    }
    session.lastTickerBatches.set(frame.channel, next);
  }

  private sendFrame(session: WsClientSession, frame: HubServerFrame): void {
    if (session.closed || session.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      if (frame.type === "health") {
        // Keep changing event/error times in the HTTP snapshot, without
        // re-announcing the same ongoing incident on every retry or tick.
        const signature = JSON.stringify(frame.venues, (key, value) =>
          key === "lastEventTs" || key === "lastErrorTs" ? undefined : value,
        );
        if (signature === session.lastHealthSignature) return;
        session.lastHealthSignature = signature;
      }
      if (
        frame.type === "event" && frame.replayable === false &&
        frame.channel.startsWith("tickers:") && Array.isArray(frame.payload)
      ) {
        this.sendTickerBatch(session, frame, frame.payload);
        return;
      }
      // Keep latency-sensitive bars, derivatives and control frames out of zlib.
      session.ws.send(JSON.stringify(frame), { compress: false });
    } catch {
      // Ignore send error on closing socket; close handler cleans up session.
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.isAuthorized(req)) {
        sendJson(res, 401, {
          error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
        });
        return;
      }

      if (req.method !== "GET") {
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "Only GET requests are supported");
      }

      const limit = this.rateLimiter.allow();
      if (!limit.allowed) {
        throw new HttpError(
          429,
          "HUB_RATE_LIMITED",
          "Too many requests to Market Hub",
          limit.retryAfterSec,
        );
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      switch (url.pathname) {
        case HUB_API_PATHS.health: {
          sendJson(res, 200, this.buildHealthResponse());
          return;
        }
        case HUB_API_PATHS.instruments: {
          const payload = await this.handleInstrumentsRequest(url);
          sendJson(res, 200, payload);
          return;
        }
        case HUB_API_PATHS.bars: {
          const payload = await this.handleBarsRequest(url);
          sendJson(res, 200, payload);
          return;
        }
        case HUB_API_PATHS.derivatives: {
          const payload = await this.handleDerivativesRequest(url);
          sendJson(res, 200, payload);
          return;
        }
        case HUB_API_PATHS.tickers: {
          const payload = await this.handleTickersRequest(url);
          sendJson(res, 200, payload);
          return;
        }
        default:
          throw new HttpError(404, "NOT_FOUND", `Unknown endpoint: ${url.pathname}`);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(
          res,
          err.statusCode,
          { error: { code: err.code, message: err.message } },
          err.retryAfterSec !== undefined
            ? { "retry-after": String(err.retryAfterSec) }
            : undefined,
        );
        return;
      }
      sendJson(res, 500, {
        error: {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private buildHealthResponse(): HubHealthResponse {
    const stats = this.store.getStats();
    const venues = this.collector.getVenueHealthMap();
    const status = this.collector.getOverallHealthStatus(venues);
    const nowTs = this.now();
    return {
      ok: status !== "unhealthy",
      status,
      hubBootId: stats.hubBootId,
      minSeq: stats.minSeq,
      headSeq: stats.headSeq,
      retentionMs: stats.retentionMs,
      bufferedEvents: stats.bufferedEvents,
      uptimeMs: Math.max(0, nowTs - this.startedTs),
      wsClients: this.clients.size,
      venues,
      updatedTs: nowTs,
    };
  }

  private async handleInstrumentsRequest(url: URL): Promise<HubInstrumentsResponse> {
    const rawVenue = url.searchParams.get("venue")?.trim().toLowerCase();
    if (rawVenue !== undefined && rawVenue.length > 0 && !this.collector.hasVenue(rawVenue)) {
      throw new HttpError(400, "UNSUPPORTED_VENUE", `Venue '${rawVenue}' is not enabled`);
    }
    const targetVenues = rawVenue ? [rawVenue] : this.collector.venues;
    const cacheKey = `instruments|${targetVenues.join(",")}`;

    return await this.cache.getOrLoad(cacheKey, this.instrumentsCacheTtlMs, async () => {
      const merged: Instrument[] = [];
      for (const venue of targetVenues) {
        const feed = this.collector.getFeedForVenue(venue);
        if (feed.discoverInstruments) {
          try {
            const discovered = await feed.discoverInstruments(venue);
            for (const inst of discovered) {
              this.collector.registerInstrument(inst);
            }
            this.collector.recordUpstreamHttpSuccess(venue, "http:instruments");
          } catch (err) {
            this.collector.recordUpstreamHttpFailure(venue, "http:instruments", err);
            // Fall back to already-registered catalog entries for this venue only.
          }
        }
        merged.push(...this.collector.listInstruments(venue));
      }
      return {
        ...(rawVenue ? { venue: rawVenue } : {}),
        instruments: merged,
        updatedTs: this.now(),
      };
    });
  }

  private async resolveInstrumentOrThrow(instrumentId: string): Promise<Instrument> {
    let inst: Instrument | null;
    try {
      inst = await this.collector.resolveInstrument(instrumentId);
    } catch (err) {
      const venue = extractVenueFromInstrumentId(instrumentId) ?? "unknown";
      this.collector.recordUpstreamHttpFailure(venue, "http:instruments", err);
      throw mapUpstreamErrorToHttp(err, this.now());
    }
    if (!inst) {
      throw new HttpError(404, "INSTRUMENT_NOT_FOUND", `Unknown instrument: ${instrumentId}`);
    }
    return inst;
  }

  private async handleBarsRequest(url: URL): Promise<HubBarsResponse> {
    const instrumentId = parseRequiredParam(url, "instrumentId");
    const rawTf = parseRequiredParam(url, "timeframe");
    const parsedTf = TimeframeSchema.safeParse(rawTf);
    if (!parsedTf.success) {
      throw new HttpError(400, "BAD_REQUEST", `Invalid timeframe: ${rawTf}`);
    }
    const timeframe: Timeframe = parsedTf.data;
    const sinceTs = parseOptionalNonNegativeInt(url.searchParams.get("sinceTs"), "sinceTs");
    const untilTs = parseOptionalNonNegativeInt(url.searchParams.get("untilTs"), "untilTs");
    const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit", MAX_BARS_LIMIT);

    if (sinceTs !== undefined && untilTs !== undefined && untilTs < sinceTs) {
      throw new HttpError(400, "BAD_REQUEST", "untilTs must be >= sinceTs");
    }

    const cacheKey = `bars|${instrumentId}|${timeframe}|${sinceTs ?? ""}|${untilTs ?? ""}|${limit ?? ""}`;

    return await this.cache.getOrLoad(cacheKey, this.barsCacheTtlMs, async () => {
      const inst = await this.resolveInstrumentOrThrow(instrumentId);
      const venue = inst.venue.toLowerCase();
      const feed = this.collector.getFeedForVenue(venue);
      const queryOpts = {
        ...(sinceTs !== undefined ? { sinceTs } : {}),
        ...(untilTs !== undefined ? { untilTs } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
      try {
        const result = feed.fetchHistoricalBarsWithMeta
          ? await feed.fetchHistoricalBarsWithMeta(inst, timeframe, queryOpts)
          : { bars: await feed.fetchHistoricalBars(inst, timeframe, queryOpts) };
        const strictBars = result.bars.filter((bar) => bar.instrumentId === instrumentId);
        const coveredRanges =
          result.coveredRanges ?? deriveCoverageFromBars(strictBars);
        this.collector.recordUpstreamHttpSuccess(venue, `http:bars:${instrumentId}`);
        return {
          instrumentId,
          timeframe,
          bars: strictBars,
          coveredRanges,
          degraded: Boolean(result.degraded),
          updatedTs: this.now(),
        };
      } catch (err) {
        this.collector.recordUpstreamHttpFailure(venue, `http:bars:${instrumentId}`, err);
        const fallback = this.store.queryBufferedClosedBars({
          instrumentId,
          timeframe,
          ...(sinceTs !== undefined ? { sinceTs } : {}),
          ...(untilTs !== undefined ? { untilTs } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        if (fallback.length > 0) {
          return {
            instrumentId,
            timeframe,
            bars: fallback,
            coveredRanges: deriveCoverageFromBars(fallback),
            degraded: true,
            updatedTs: this.now(),
          };
        }
        throw mapUpstreamErrorToHttp(err, this.now());
      }
    });
  }

  private async handleDerivativesRequest(url: URL): Promise<HubDerivativesResponse> {
    const instrumentId = parseRequiredParam(url, "instrumentId");
    const kinds = parseDerivativeKinds(url);
    const sinceTs = parseOptionalNonNegativeInt(url.searchParams.get("sinceTs"), "sinceTs");
    const untilTs = parseOptionalNonNegativeInt(url.searchParams.get("untilTs"), "untilTs");
    const limit = parseOptionalPositiveInt(
      url.searchParams.get("limit"),
      "limit",
      MAX_DERIVATIVES_LIMIT,
    );
    const granularity = url.searchParams.get("granularity")?.trim() || undefined;

    if (sinceTs !== undefined && untilTs !== undefined && untilTs < sinceTs) {
      throw new HttpError(400, "BAD_REQUEST", "untilTs must be >= sinceTs");
    }

    const sortedKinds = [...kinds].sort();
    const cacheKey = `deriv|${instrumentId}|${sortedKinds.join(",")}|${sinceTs ?? ""}|${untilTs ?? ""}|${limit ?? ""}|${granularity ?? ""}`;

    return await this.cache.getOrLoad(cacheKey, this.derivativesCacheTtlMs, async () => {
      const inst = await this.resolveInstrumentOrThrow(instrumentId);
      const venue = inst.venue.toLowerCase();
      const feed = this.collector.getFeedForVenue(venue);
      try {
        const rows = await feed.fetchHistoricalDerivatives(inst, sortedKinds, {
          ...(sinceTs !== undefined ? { sinceTs } : {}),
          ...(untilTs !== undefined ? { untilTs } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(granularity !== undefined ? { granularity } : {}),
        });
        const strictRows = rows.filter((row) => row.instrumentId === instrumentId);
        this.collector.recordUpstreamHttpSuccess(venue, `http:derivatives:${instrumentId}`);
        return {
          instrumentId,
          kinds: sortedKinds,
          derivatives: strictRows,
          degraded: false,
          updatedTs: this.now(),
        };
      } catch (err) {
        this.collector.recordUpstreamHttpFailure(venue, `http:derivatives:${instrumentId}`, err);
        const fallback = this.store.queryBufferedDerivatives({
          instrumentId,
          kinds: sortedKinds,
          ...(sinceTs !== undefined ? { sinceTs } : {}),
          ...(untilTs !== undefined ? { untilTs } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        if (fallback.length > 0) {
          return {
            instrumentId,
            kinds: sortedKinds,
            derivatives: fallback,
            degraded: true,
            updatedTs: this.now(),
          };
        }
        throw mapUpstreamErrorToHttp(err, this.now());
      }
    });
  }

  private async handleTickersRequest(url: URL): Promise<HubTickersResponse> {
    const venue = parseRequiredParam(url, "venue").toLowerCase();
    if (!this.collector.hasVenue(venue)) {
      throw new HttpError(400, "UNSUPPORTED_VENUE", `Venue '${venue}' is not enabled`);
    }

    const latest = this.store.getLatestTickers(venue);
    const nowTs = this.now();
    if (
      latest.tickers.length > 0 &&
      latest.updatedTs > 0 &&
      nowTs - latest.updatedTs <= this.tickersCacheTtlMs
    ) {
      return {
        venue,
        tickers: latest.tickers,
        updatedTs: latest.updatedTs,
      };
    }

    const cacheKey = `tickers|${venue}`;
    return await this.cache.getOrLoad(cacheKey, this.tickersCacheTtlMs, async () => {
      const feed = this.collector.getFeedForVenue(venue);
      if (!feed.fetchMarketTickerSnapshots) {
        return {
          venue,
          tickers: latest.tickers,
          updatedTs: latest.updatedTs || this.now(),
        };
      }
      try {
        const fetched = await feed.fetchMarketTickerSnapshots(venue);
        const strictTickers: MarketTickerSnapshot[] = fetched.filter(
          (snap) => snap.venue.toLowerCase() === venue,
        );
        this.collector.recordUpstreamHttpSuccess(venue, "http:tickers");
        return {
          venue,
          tickers: strictTickers,
          updatedTs: this.now(),
        };
      } catch (err) {
        this.collector.recordUpstreamHttpFailure(venue, "http:tickers", err);
        if (latest.tickers.length > 0) {
          return {
            venue,
            tickers: latest.tickers,
            updatedTs: latest.updatedTs,
          };
        }
        throw mapUpstreamErrorToHttp(err, this.now());
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }

    for (const session of [...this.clients]) {
      if (session.pingTimer) {
        clearInterval(session.pingTimer);
        session.pingTimer = null;
      }
      if (session.pongTimer) {
        clearTimeout(session.pongTimer);
        session.pongTimer = null;
      }
      session.closed = true;
      session.pendingLiveQueue.length = 0;
      try {
        session.ws.terminate();
      } catch {
        // Ignore close error.
      }
    }
    this.clients.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    await this.collector.stop();
    if (this.ownsHealthMonitor) {
      await this.healthMonitor.close();
    }
    this.store.close();
  }
}

export async function startMarketHubServer(
  options: MarketHubServerOptions,
): Promise<StartedMarketHubServer> {
  const server = new MarketHubServer(options);
  return await server.start();
}
