import {
  attachWebSocketKeepalive,
  createProxiedWebSocket,
  DEFAULT_WS_PING_INTERVAL_MS,
  DEFAULT_WS_PONG_TIMEOUT_MS,
  type WebSocketKeepaliveHandle,
} from "./proxy-support.js";
import type { WebSocketLike } from "./market-feed.js";

export const DEFAULT_COMBINED_STREAM_MAX_STREAMS = 1_024;
export const DEFAULT_COMBINED_STREAM_CONTROL_PACE_MS = 250;
export const DEFAULT_COMBINED_STREAM_MAX_BATCH = 50;
export const DEFAULT_COMBINED_STREAM_MAX_LIFETIME_MS = 23 * 60 * 60 * 1_000;
export const DEFAULT_COMBINED_STREAM_CONTROL_ACK_TIMEOUT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;

/** A local control deadline carries a request ID, never an HTTP status. */
export class ControlAckTimeoutError extends Error {}

export interface BinanceCombinedStreamMuxOptions {
  readonly url: string;
  readonly wsFactory?: (url: string) => WebSocketLike;
  readonly maxStreamsPerConnection?: number;
  readonly controlPaceMs?: number;
  readonly maxStreamsPerControlFrame?: number;
  readonly maxConnectionLifetimeMs?: number;
  readonly controlAckTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly wsPingIntervalMs?: number;
  readonly wsPongTimeoutMs?: number;
  readonly now?: () => number;
  readonly explicitProxyUrl?: string | null;
  readonly onSocketError?: (info: { readonly shardId: number; readonly error: unknown }) => void;
  readonly onSocketActivity?: (shardId: number) => void;
  readonly onShardRemoved?: (shardId: number) => void;
  readonly onReconnect?: (info: {
    readonly shardId: number;
    readonly attempt: number;
    readonly streamNames: readonly string[];
  }) => void;
}

/** Return false to reject a malformed frame as evidence of a healthy stream. */
type StreamDataListener = (data: unknown) => unknown;

interface MuxShard {
  readonly id: number;
  readonly streams: Map<string, Set<StreamDataListener>>;
  readonly pendingSub: Set<string>;
  readonly pendingUnsub: Set<string>;
  readonly inFlightUnsub: Set<string>;
  readonly rotatingPendingSub: Set<string>;
  readonly rotatingInFlightSub: Set<string>;
  readonly rotatingAckedSub: Set<string>;
  readonly pendingControlReqs: Map<
    number,
    {
      readonly socket: WebSocketLike;
      readonly method: "SUBSCRIBE" | "UNSUBSCRIBE";
      readonly params: readonly string[];
      readonly isRotation: boolean;
      readonly timer: ReturnType<typeof setTimeout> | null;
    }
  >;
  socket: WebSocketLike | null;
  rotatingSocket: WebSocketLike | null;
  socketKeepalive: WebSocketKeepaliveHandle | null;
  rotatingKeepalive: WebSocketKeepaliveHandle | null;
  rotationPending: boolean;
  socketOpen: boolean;
  openTimer: ReturnType<typeof setTimeout> | null;
  controlTimer: ReturnType<typeof setTimeout> | null;
  rotatingControlTimer: ReturnType<typeof setTimeout> | null;
  lifetimeTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  lastControlSentTs: number;
  reconnectAttempt: number;
  nextMsgId: number;
  nextSilenceCheckId: number;
  missedAckRound: boolean;
  lastActivityTs: number | null;
  disposed: boolean;
}

function parseCombinedJson(raw: unknown): unknown {
  if (typeof raw === "string") {
    return JSON.parse(raw);
  }
  if (raw instanceof Uint8Array) {
    return JSON.parse(new TextDecoder().decode(raw));
  }
  if (raw && typeof raw === "object") {
    return raw;
  }
  return null;
}

function extractSocketError(event: unknown): unknown {
  if (event instanceof Error) return event;
  if (event && typeof event === "object") {
    const obj = event as { error?: unknown; message?: unknown; code?: unknown; msg?: unknown };
    if (obj.error instanceof Error) {
      const msg = obj.error.message.trim();
      if (msg.length > 0) return obj.error;
      const agg = obj.error as { errors?: unknown; code?: unknown };
      if (Array.isArray(agg.errors)) {
        const sub = agg.errors.find((item) => item instanceof Error && item.message.trim().length > 0);
        if (sub) return sub;
      }
      if (typeof agg.code === "string" && agg.code.trim().length > 0) {
        return new Error(`WebSocket error (${agg.code.trim()})`);
      }
    }
    if (typeof obj.message === "string" && obj.message.trim().length > 0) {
      return new Error(obj.message.trim());
    }
    if (typeof obj.msg === "string" && obj.msg.trim().length > 0) {
      const codePrefix = typeof obj.code === "number" || typeof obj.code === "string" ? `${obj.code}: ` : "";
      return new Error(`${codePrefix}${obj.msg.trim()}`);
    }
  }
  return event;
}

function isBinanceControlErrorFrame(parsed: Record<string, unknown>): boolean {
  if ("error" in parsed && parsed.error !== undefined && parsed.error !== null) {
    return true;
  }
  return typeof parsed.code === "number" && parsed.code !== 0 && !("stream" in parsed);
}

/**
 * Multiplexed Binance Combined Stream WebSocket pool.
 * - Shards up to `maxStreamsPerConnection` streams per socket (default 1,024).
 * - Batches and paces client `SUBSCRIBE`/`UNSUBSCRIBE` frames to stay <= 4 msg/s (below Binance's 5 msg/s limit).
 * - Smoothly rotates connections before the 24-hour TTL and resubscribes automatically on reconnect.
 */
export class BinanceCombinedStreamMux {
  private readonly url: string;
  private readonly wsFactory: (url: string) => WebSocketLike;
  private readonly maxStreamsPerConnection: number;
  private readonly controlPaceMs: number;
  private readonly maxStreamsPerControlFrame: number;
  private readonly maxConnectionLifetimeMs: number;
  private readonly controlAckTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly wsPingIntervalMs: number;
  private readonly wsPongTimeoutMs: number;
  private readonly now: () => number;
  private readonly onSocketError?: (info: { readonly shardId: number; readonly error: unknown }) => void;
  private readonly onSocketActivity?: (shardId: number) => void;
  private readonly onShardRemoved?: (shardId: number) => void;
  private readonly onReconnect?: (info: {
    readonly shardId: number;
    readonly attempt: number;
    readonly streamNames: readonly string[];
  }) => void;
  private readonly shards: MuxShard[] = [];
  private nextShardId = 1;
  private closed = false;

  constructor(options: BinanceCombinedStreamMuxOptions) {
    this.url = options.url;
    this.wsFactory =
      options.wsFactory ??
      ((wsUrl: string) =>
        createProxiedWebSocket(wsUrl, {
          explicitProxy: options.explicitProxyUrl,
        }) as unknown as WebSocketLike);
    this.maxStreamsPerConnection = Math.max(
      1,
      options.maxStreamsPerConnection ?? DEFAULT_COMBINED_STREAM_MAX_STREAMS,
    );
    this.controlPaceMs = Math.max(
      0,
      options.controlPaceMs ?? DEFAULT_COMBINED_STREAM_CONTROL_PACE_MS,
    );
    this.maxStreamsPerControlFrame = Math.max(
      1,
      options.maxStreamsPerControlFrame ?? DEFAULT_COMBINED_STREAM_MAX_BATCH,
    );
    this.maxConnectionLifetimeMs = Math.max(
      1,
      options.maxConnectionLifetimeMs ?? DEFAULT_COMBINED_STREAM_MAX_LIFETIME_MS,
    );
    this.controlAckTimeoutMs = Math.max(
      10,
      options.controlAckTimeoutMs ?? DEFAULT_COMBINED_STREAM_CONTROL_ACK_TIMEOUT_MS,
    );
    this.reconnectBaseMs = Math.max(1, options.reconnectBaseMs ?? 200);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 15_000);
    this.wsPingIntervalMs = Math.max(0, options.wsPingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS);
    this.wsPongTimeoutMs = Math.max(0, options.wsPongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
    this.onSocketError = options.onSocketError;
    this.onSocketActivity = options.onSocketActivity;
    this.onShardRemoved = options.onShardRemoved;
    this.onReconnect = options.onReconnect;
  }

  getConnectionCount(): number {
    return this.shards.filter((s) => !s.disposed && (s.socket !== null || s.rotatingSocket !== null)).length;
  }

  getActiveStreamCount(): number {
    let count = 0;
    for (const shard of this.shards) {
      if (!shard.disposed) {
        count += shard.streams.size;
      }
    }
    return count;
  }

  subscribe(streamName: string, listener: StreamDataListener): () => void {
    if (this.closed) {
      return () => {};
    }
    const normalized = streamName.trim();
    if (!normalized) {
      return () => {};
    }

    let shard =
      this.shards.find((s) => !s.disposed && s.streams.has(normalized)) ??
      this.shards.find((s) => {
        if (s.disposed) return false;
        const occupied = new Set<string>([
          ...s.streams.keys(),
          ...s.pendingUnsub,
          ...s.inFlightUnsub,
          ...s.rotatingPendingSub,
          ...s.rotatingInFlightSub,
          ...s.rotatingAckedSub,
        ]);
        return occupied.size < this.maxStreamsPerConnection;
      });

    if (!shard) {
      shard = this.createShard();
      this.shards.push(shard);
    }

    let listeners = shard.streams.get(normalized);
    if (!listeners) {
      listeners = new Set<StreamDataListener>();
      shard.streams.set(normalized, listeners);
      shard.pendingUnsub.delete(normalized);
      shard.pendingSub.add(normalized);
      if (shard.socket === null && shard.rotatingSocket === null && shard.reconnectTimer === null) {
        this.connectShardSocket(shard, false);
      } else {
        this.scheduleControlFlush(shard);
        if (shard.rotatingSocket !== null && shard.rotatingSocket.readyState === 1) {
          this.flushRotatingQueue(shard, shard.rotatingSocket);
        }
      }
    }
    listeners.add(listener);

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const currentListeners = shard.streams.get(normalized);
      if (!currentListeners) return;
      currentListeners.delete(listener);
      if (currentListeners.size > 0) return;

      shard.streams.delete(normalized);
      shard.pendingSub.delete(normalized);
      shard.pendingUnsub.add(normalized);

      if (shard.streams.size === 0 && !shard.disposed) {
        // Defer tear-down slightly through normal control flush or close immediately if empty
        this.disposeShard(shard);
        const idx = this.shards.indexOf(shard);
        if (idx >= 0) {
          this.shards.splice(idx, 1);
        }
      } else {
        this.scheduleControlFlush(shard);
      }
    };
  }

  /** Let all stalled bars on one silent socket share a single paced subscription probe. */
  probeSharedConnection(streamName: string): boolean {
    const shard = this.shards.find(s => s.streams.has(streamName));
    if (!shard || shard.streams.size < 2) return false;
    if (!shard.socketOpen) return true;
    if (shard.lastActivityTs !== null && this.now() - shard.lastActivityTs < this.controlAckTimeoutMs) {
      return false; // Other streams are live. Let the supervisor restart just this stream.
    }
    if (shard.pendingSub.size > 0 || shard.pendingUnsub.size > 0) return true;
    for (const req of shard.pendingControlReqs.values()) {
      if (req.socket === shard.socket) return true;
    }
    shard.pendingSub.add(streamName);
    this.scheduleControlFlush(shard);
    return true;
  }

  isStreamTransportAlive(streamName: string): boolean {
    if (this.closed || this.wsPingIntervalMs <= 0) return false;
    const normalized = streamName.trim().toLowerCase();
    const shard = this.shards.find((s) => s.streams.has(normalized));
    if (!shard || shard.disposed || !shard.socketOpen || shard.socket === null) return false;
    if (shard.pendingSub.has(normalized)) return false;
    for (const req of shard.pendingControlReqs.values()) {
      if (
        req.socket === shard.socket &&
        req.method === "SUBSCRIBE" &&
        req.params.includes(normalized)
      ) {
        return false;
      }
    }
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const shard of this.shards) {
      this.disposeShard(shard);
    }
    this.shards.length = 0;
  }

  private createShard(): MuxShard {
    return {
      id: this.nextShardId++,
      streams: new Map(),
      pendingSub: new Set(),
      pendingUnsub: new Set(),
      inFlightUnsub: new Set(),
      rotatingPendingSub: new Set(),
      rotatingInFlightSub: new Set(),
      rotatingAckedSub: new Set(),
      pendingControlReqs: new Map(),
      socket: null,
      rotatingSocket: null,
      socketKeepalive: null,
      rotatingKeepalive: null,
      rotationPending: false,
      socketOpen: false,
      openTimer: null,
      controlTimer: null,
      rotatingControlTimer: null,
      lifetimeTimer: null,
      reconnectTimer: null,
      lastControlSentTs: 0,
      reconnectAttempt: 0,
      nextMsgId: 1,
      nextSilenceCheckId: 1,
      missedAckRound: false,
      lastActivityTs: null,
      disposed: false,
    };
  }

  private clearShardTimers(shard: MuxShard): void {
    if (shard.openTimer !== null) {
      clearTimeout(shard.openTimer);
      shard.openTimer = null;
    }
    if (shard.controlTimer !== null) {
      clearTimeout(shard.controlTimer);
      shard.controlTimer = null;
    }
    if (shard.rotatingControlTimer !== null) {
      clearTimeout(shard.rotatingControlTimer);
      shard.rotatingControlTimer = null;
    }
    if (shard.lifetimeTimer !== null) {
      clearTimeout(shard.lifetimeTimer);
      shard.lifetimeTimer = null;
    }
    if (shard.reconnectTimer !== null) {
      clearTimeout(shard.reconnectTimer);
      shard.reconnectTimer = null;
    }
  }

  private disposeShard(shard: MuxShard): void {
    if (shard.disposed) return;
    shard.disposed = true;
    this.onShardRemoved?.(shard.id);
    this.clearShardTimers(shard);
    const sockets = [shard.socket, shard.rotatingSocket];
    shard.socketKeepalive?.dispose();
    shard.rotatingKeepalive?.dispose();
    shard.socketKeepalive = null;
    shard.rotatingKeepalive = null;
    shard.socket = null;
    shard.rotatingSocket = null;
    shard.socketOpen = false;
    shard.pendingSub.clear();
    shard.pendingUnsub.clear();
    shard.inFlightUnsub.clear();
    shard.rotatingPendingSub.clear();
    shard.rotatingInFlightSub.clear();
    shard.rotatingAckedSub.clear();
    for (const entry of shard.pendingControlReqs.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
    }
    shard.pendingControlReqs.clear();
    shard.streams.clear();
    for (const sock of sockets) {
      if (!sock) continue;
      try {
        sock.close();
      } catch {
        // Ignore teardown close errors
      }
    }
  }

  private clearPendingReqsForSocket(shard: MuxShard, socket: WebSocketLike): void {
    for (const [id, entry] of shard.pendingControlReqs.entries()) {
      if (entry.socket === socket) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        shard.pendingControlReqs.delete(id);
      }
    }
  }

  private noteActivity(shard: MuxShard): void {
    shard.lastActivityTs = this.now();
    shard.nextSilenceCheckId = shard.nextMsgId;
    shard.missedAckRound = false;
    shard.reconnectAttempt = 0;
    this.onSocketActivity?.(shard.id);
  }

  private dropPrimary(shard: MuxShard, socket: WebSocketLike): void {
    if (shard.socket !== socket) return;
    shard.socketKeepalive?.dispose();
    shard.socketKeepalive = null;
    shard.socket = null;
    shard.socketOpen = false;
    this.clearPendingReqsForSocket(shard, socket);
    shard.inFlightUnsub.clear();
    if (shard.controlTimer !== null) clearTimeout(shard.controlTimer);
    if (shard.lifetimeTimer !== null) clearTimeout(shard.lifetimeTimer);
    shard.controlTimer = null;
    shard.lifetimeTimer = null;
    try {
      if (typeof socket.terminate === "function") {
        socket.terminate();
      } else {
        socket.close();
      }
    } catch {
      // The socket may already have closed.
    }
    // A rotation already in progress owns the replacement (and its own timeout).
    if (!shard.rotatingSocket) this.scheduleReconnect(shard);
  }

  private abortRotation(shard: MuxShard, socket: WebSocketLike): void {
    if (shard.rotatingControlTimer !== null) {
      clearTimeout(shard.rotatingControlTimer);
      shard.rotatingControlTimer = null;
    }
    this.clearPendingReqsForSocket(shard, socket);
    shard.rotatingPendingSub.clear();
    shard.rotatingInFlightSub.clear();
    shard.rotatingAckedSub.clear();
    if (shard.rotatingSocket === socket) {
      shard.rotatingKeepalive?.dispose();
      shard.rotatingKeepalive = null;
      shard.rotatingSocket = null;
    }
    shard.rotationPending = true;
    try {
      if (typeof socket.terminate === "function") {
        socket.terminate();
      } else {
        socket.close();
      }
    } catch {
      // Ignore close error on rejected/failed rotation socket
    }
    if (shard.streams.size > 0 && shard.reconnectTimer === null) {
      this.scheduleReconnect(shard);
    }
  }

  private connectShardSocket(shard: MuxShard, isRotation: boolean): void {
    if (shard.disposed || this.closed || shard.streams.size === 0) {
      return;
    }
    let socket: WebSocketLike;
    try {
      socket = this.wsFactory(this.url);
    } catch (error) {
      shard.rotationPending = isRotation;
      this.onSocketError?.({ shardId: shard.id, error });
      this.scheduleReconnect(shard);
      return;
    }
    const keepalive = attachWebSocketKeepalive(socket, {
      pingIntervalMs: this.wsPingIntervalMs,
      pongTimeoutMs: this.wsPongTimeoutMs,
      onTimeout: (err) => {
        if (shard.disposed || this.closed) return;
        if (shard.rotatingSocket === socket) {
          this.abortRotation(shard, socket);
          this.onSocketError?.({ shardId: shard.id, error: err });
          return;
        }
        if (shard.socket !== socket) return;
        this.dropPrimary(shard, socket);
        this.onSocketError?.({ shardId: shard.id, error: err });
      },
    });
    if (isRotation) {
      shard.rotatingKeepalive?.dispose();
      shard.rotatingSocket = socket;
      shard.rotatingKeepalive = keepalive;
    } else {
      shard.socketKeepalive?.dispose();
      shard.socket = socket;
      shard.socketKeepalive = keepalive;
      shard.socketOpen = false;
      shard.rotationPending = false;
    }

    const finishHandshake = (): void => {
      if (shard.openTimer !== openTimer) return;
      clearTimeout(openTimer);
      shard.openTimer = null;
    };
    const handleOpen = (): void => {
      finishHandshake();
      if (shard.disposed || this.closed || (socket !== shard.socket && socket !== shard.rotatingSocket)) {
        keepalive.dispose();
        try {
          socket.close();
        } catch {
          // Ignore close error
        }
        return;
      }
      keepalive.start();

      if (isRotation && shard.rotatingSocket === socket) {
        shard.rotatingPendingSub.clear();
        shard.rotatingInFlightSub.clear();
        shard.rotatingAckedSub.clear();
        for (const name of shard.streams.keys()) {
          shard.rotatingPendingSub.add(name);
        }
        this.flushRotatingQueue(shard, socket);
        return;
      }

      if (shard.socket !== socket) return;
      const wasReconnect = shard.reconnectAttempt > 0;
      const reconnectAttemptNum = shard.reconnectAttempt;
      shard.socketOpen = true;
      shard.lastActivityTs = null;
      shard.nextSilenceCheckId = shard.nextMsgId;
      shard.missedAckRound = false;
      for (const streamName of shard.streams.keys()) {
        shard.pendingSub.add(streamName);
      }
      shard.pendingUnsub.clear();
      shard.inFlightUnsub.clear();
      this.armLifetimeTimer(shard);
      this.scheduleControlFlush(shard);
      if (wasReconnect) {
        this.onReconnect?.({
          shardId: shard.id,
          attempt: reconnectAttemptNum,
          streamNames: Array.from(shard.streams.keys()),
        });
      }
    };

    const handleMessage = (event: unknown): void => {
      if (shard.disposed || this.closed || (socket !== shard.socket && socket !== shard.rotatingSocket)) return;
      try {
        const msgEvent = event as { data?: unknown };
        const parsed = parseCombinedJson(msgEvent?.data);
        if (!parsed || typeof parsed !== "object") return;
        const record = parsed as Record<string, unknown>;
        const msgId = typeof record.id === "number" ? record.id : undefined;
        const req = msgId !== undefined ? shard.pendingControlReqs.get(msgId) : undefined;
        if (isBinanceControlErrorFrame(record)) {
          if (msgId !== undefined) {
            if (req?.timer) clearTimeout(req.timer);
            shard.pendingControlReqs.delete(msgId);
          }
          this.onSocketError?.({ shardId: shard.id, error: extractSocketError(record) });
          if (socket === shard.rotatingSocket || req?.isRotation) {
            this.abortRotation(shard, socket);
            return;
          }
          if (req && socket === shard.socket) {
            if (req.method === "SUBSCRIBE") {
              for (const name of req.params) {
                if (shard.streams.has(name)) {
                  shard.pendingSub.add(name);
                }
              }
            } else {
              for (const name of req.params) {
                shard.inFlightUnsub.delete(name);
                if (!shard.streams.has(name)) {
                  shard.pendingUnsub.add(name);
                }
              }
            }
            this.scheduleControlFlush(shard);
          }
          return;
        }
        if (msgId !== undefined && record.result === null && req && req.socket === socket) {
          if (req.timer !== null) clearTimeout(req.timer);
          shard.pendingControlReqs.delete(msgId);
          if (socket === shard.socket) this.noteActivity(shard);
          if (req.isRotation && socket === shard.rotatingSocket) {
            for (const name of req.params) {
              shard.rotatingInFlightSub.delete(name);
              shard.rotatingAckedSub.add(name);
            }
            this.flushRotatingQueue(shard, socket);
          } else if (req.method === "UNSUBSCRIBE" && socket === shard.socket) {
            for (const name of req.params) {
              shard.inFlightUnsub.delete(name);
            }
          }
          return;
        }
        if (socket !== shard.socket) return;
        const envelope = record as { stream?: unknown; data?: unknown };
        if (typeof envelope.stream !== "string" || envelope.data === undefined) return;
        const listeners = shard.streams.get(envelope.stream);
        if (!listeners || listeners.size === 0) return;
        let accepted = false;
        for (const listener of listeners) {
          try {
            if (listener(envelope.data) !== false) accepted = true;
          } catch {
            // Isolate individual stream consumer errors
          }
        }
        if (accepted) this.noteActivity(shard);
      } catch {
        // Ignore malformed combined stream frame
      }
    };

    const handleCloseOrError = (event: unknown): void => {
      finishHandshake();
      if (shard.disposed || this.closed) return;
      const unwrappedError = extractSocketError(event);
      if (shard.rotatingSocket === socket) {
        this.abortRotation(shard, socket);
        this.onSocketError?.({ shardId: shard.id, error: unwrappedError });
        return;
      }
      if (shard.socket !== socket) return;
      this.dropPrimary(shard, socket);
      this.onSocketError?.({ shardId: shard.id, error: unwrappedError });
    };

    const openTimer = setTimeout(() => {
      handleCloseOrError(new Error(`Combined stream handshake timeout after ${HANDSHAKE_TIMEOUT_MS}ms`));
    }, HANDSHAKE_TIMEOUT_MS);
    shard.openTimer = openTimer;
    openTimer.unref?.();
    socket.addEventListener("open", handleOpen);
    socket.addEventListener("message", handleMessage);
    socket.addEventListener("error", handleCloseOrError);
    socket.addEventListener("close", handleCloseOrError);

    if (socket.readyState === 1) {
      handleOpen();
    }
  }

  private armLifetimeTimer(shard: MuxShard): void {
    if (shard.lifetimeTimer !== null) {
      clearTimeout(shard.lifetimeTimer);
      shard.lifetimeTimer = null;
    }
    shard.lifetimeTimer = setTimeout(() => {
      shard.lifetimeTimer = null;
      if (shard.disposed || this.closed || shard.streams.size === 0) return;
      if (shard.rotatingSocket === null) {
        this.connectShardSocket(shard, true);
      }
    }, this.maxConnectionLifetimeMs);
    shard.lifetimeTimer.unref?.();
  }

  private scheduleReconnect(shard: MuxShard): void {
    if (shard.disposed || this.closed || shard.streams.size === 0 || shard.reconnectTimer !== null) {
      return;
    }
    shard.reconnectAttempt += 1;
    const delayMs = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * (1 << Math.min(shard.reconnectAttempt - 1, 6)),
    );
    shard.reconnectTimer = setTimeout(() => {
      shard.reconnectTimer = null;
      if (shard.disposed || this.closed || shard.streams.size === 0) return;
      if (shard.socket === null) {
        this.connectShardSocket(shard, false);
      } else if (shard.rotationPending && shard.rotatingSocket === null) {
        this.connectShardSocket(shard, true);
      }
    }, delayMs);
    shard.reconnectTimer.unref?.();
  }

  private scheduleControlFlush(shard: MuxShard): void {
    if (shard.disposed || this.closed || !shard.socketOpen || shard.socket === null) {
      return;
    }
    if (shard.pendingSub.size === 0 && shard.pendingUnsub.size === 0) {
      return;
    }
    if (shard.controlTimer !== null) {
      return;
    }
    const elapsed = this.now() - shard.lastControlSentTs;
    const waitMs =
      shard.lastControlSentTs === 0 || elapsed >= this.controlPaceMs
        ? 0
        : this.controlPaceMs - elapsed;
    shard.controlTimer = setTimeout(() => {
      shard.controlTimer = null;
      this.flushControlQueue(shard);
    }, waitMs);
    shard.controlTimer.unref?.();
  }

  private flushRotatingQueue(shard: MuxShard, socket: WebSocketLike): void {
    if (shard.disposed || this.closed || shard.rotatingSocket !== socket) {
      return;
    }
    for (const name of shard.streams.keys()) {
      if (!shard.rotatingInFlightSub.has(name) && !shard.rotatingAckedSub.has(name)) {
        shard.rotatingPendingSub.add(name);
      }
    }
    for (const name of Array.from(shard.rotatingPendingSub)) {
      if (!shard.streams.has(name)) {
        shard.rotatingPendingSub.delete(name);
      }
    }
    const batch = Array.from(shard.rotatingPendingSub).slice(0, this.maxStreamsPerControlFrame);
    if (batch.length > 0) {
      const elapsed = shard.lastControlSentTs === 0 ? this.controlPaceMs : this.now() - shard.lastControlSentTs;
      if (this.controlPaceMs > 0 && elapsed < this.controlPaceMs) {
        if (shard.rotatingControlTimer === null) {
          shard.rotatingControlTimer = setTimeout(() => {
            shard.rotatingControlTimer = null;
            this.flushRotatingQueue(shard, socket);
          }, this.controlPaceMs - elapsed);
          shard.rotatingControlTimer.unref?.();
        }
        return;
      }
      for (const name of batch) {
        shard.rotatingPendingSub.delete(name);
      }
      const sent = this.sendControlFrame(shard, socket, "SUBSCRIBE", batch, true);
      if (!sent) {
        this.abortRotation(shard, socket);
        return;
      }
      for (const name of batch) {
        shard.rotatingInFlightSub.add(name);
      }
    }

    for (const name of shard.streams.keys()) {
      if (!shard.rotatingInFlightSub.has(name) && !shard.rotatingAckedSub.has(name)) {
        shard.rotatingPendingSub.add(name);
      }
    }
    if (shard.rotatingPendingSub.size > 0) {
      if (shard.rotatingControlTimer === null) {
        const waitMs = Math.max(0, this.controlPaceMs);
        shard.rotatingControlTimer = setTimeout(() => {
          shard.rotatingControlTimer = null;
          this.flushRotatingQueue(shard, socket);
        }, waitMs);
        shard.rotatingControlTimer.unref?.();
      }
      return;
    }

    this.tryCompleteRotation(shard, socket);
  }

  private tryCompleteRotation(shard: MuxShard, socket: WebSocketLike): void {
    if (shard.disposed || this.closed || shard.rotatingSocket !== socket) {
      return;
    }
    if (shard.rotatingPendingSub.size > 0 || shard.rotatingInFlightSub.size > 0) {
      return;
    }
    for (const name of shard.streams.keys()) {
      if (!shard.rotatingAckedSub.has(name)) {
        shard.rotatingPendingSub.add(name);
      }
    }
    if (shard.rotatingPendingSub.size > 0) {
      this.flushRotatingQueue(shard, socket);
      return;
    }

    // All active streams (including mid-rotation additions) have been ACKed on rotatingSocket.
    const oldSocket = shard.socket;
    const oldKeepalive = shard.socketKeepalive;
    shard.socket = socket;
    shard.socketKeepalive = shard.rotatingKeepalive;
    shard.rotatingSocket = null;
    shard.rotatingKeepalive = null;
    oldKeepalive?.dispose();
    shard.rotationPending = false;
    shard.socketOpen = true;
    this.noteActivity(shard);
    if (oldSocket && oldSocket !== socket) {
      this.clearPendingReqsForSocket(shard, oldSocket);
    }
    shard.pendingUnsub.clear();
    shard.inFlightUnsub.clear();
    for (const name of shard.rotatingAckedSub) {
      if (!shard.streams.has(name)) {
        shard.pendingUnsub.add(name);
      }
    }
    shard.pendingSub.clear();
    shard.rotatingAckedSub.clear();
    this.armLifetimeTimer(shard);
    if (oldSocket && oldSocket !== socket) {
      try {
        oldSocket.close();
      } catch {
        // Ignore close error on retired socket
      }
    }
    if (shard.pendingUnsub.size > 0 || shard.pendingSub.size > 0) {
      this.scheduleControlFlush(shard);
    }
  }

  private flushControlQueue(shard: MuxShard): void {
    if (shard.disposed || this.closed || !shard.socketOpen || shard.socket === null) {
      return;
    }
    if (
      this.controlPaceMs > 0 &&
      shard.lastControlSentTs > 0 &&
      this.now() - shard.lastControlSentTs < this.controlPaceMs
    ) {
      this.scheduleControlFlush(shard);
      return;
    }
    let sent = true;
    if (shard.pendingUnsub.size > 0) {
      const batch = Array.from(shard.pendingUnsub).slice(0, this.maxStreamsPerControlFrame);
      for (const name of batch) {
        shard.pendingUnsub.delete(name);
        shard.inFlightUnsub.add(name);
      }
      sent = this.sendControlFrame(shard, shard.socket, "UNSUBSCRIBE", batch);
      if (!sent) {
        for (const name of batch) {
          shard.inFlightUnsub.delete(name);
        }
      }
    } else if (shard.pendingSub.size > 0) {
      const batch = Array.from(shard.pendingSub).slice(0, this.maxStreamsPerControlFrame);
      for (const name of batch) {
        shard.pendingSub.delete(name);
      }
      sent = this.sendControlFrame(shard, shard.socket, "SUBSCRIBE", batch);
    }
    if (!sent && shard.socket !== null && shard.socket.readyState !== 1) {
      this.dropPrimary(shard, shard.socket);
      return;
    }
    if (shard.pendingUnsub.size > 0 || shard.pendingSub.size > 0) {
      this.scheduleControlFlush(shard);
    }
  }

  private sendControlFrame(
    shard: MuxShard,
    socket: WebSocketLike,
    method: "SUBSCRIBE" | "UNSUBSCRIBE",
    params: readonly string[],
    isRotation = false,
  ): boolean {
    if (params.length === 0 || typeof socket.send !== "function") {
      return true;
    }
    const id = shard.nextMsgId++;
    const payload = JSON.stringify({
      method,
      params,
      id,
    });
    shard.lastControlSentTs = this.now();
    try {
      socket.send(payload);
      const timer = setTimeout(() => {
        const entry = shard.pendingControlReqs.get(id);
        if (!entry || shard.disposed || this.closed) return;
        shard.pendingControlReqs.delete(id);
        this.onSocketError?.({
          shardId: shard.id,
          error: new ControlAckTimeoutError(`Control ${method} ACK timeout after ${this.controlAckTimeoutMs}ms (id=${id})`),
        });
        if (entry.isRotation || socket === shard.rotatingSocket) {
          this.abortRotation(shard, socket);
          return;
        }
        if (socket === shard.socket) {
          // Count independent silent rounds, never multiple frames sent together.
          // Any data or matching ACK since send invalidates that frame as evidence.
          if (id >= shard.nextSilenceCheckId) {
            if (shard.missedAckRound) {
              this.dropPrimary(shard, socket);
              return;
            }
            shard.missedAckRound = true;
            shard.nextSilenceCheckId = shard.nextMsgId;
          }
          if (entry.method === "SUBSCRIBE") {
            for (const name of entry.params) {
              if (shard.streams.has(name)) {
                shard.pendingSub.add(name);
              }
            }
          } else {
            for (const name of entry.params) {
              shard.inFlightUnsub.delete(name);
              if (!shard.streams.has(name)) {
                shard.pendingUnsub.add(name);
              }
            }
          }
          this.scheduleControlFlush(shard);
        }
      }, this.controlAckTimeoutMs);
      timer.unref?.();
      shard.pendingControlReqs.set(id, { socket, method, params, isRotation, timer });
      while (shard.pendingControlReqs.size > 256) {
        const oldestKey = shard.pendingControlReqs.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = shard.pendingControlReqs.get(oldestKey);
        if (oldest?.timer) clearTimeout(oldest.timer);
        shard.pendingControlReqs.delete(oldestKey);
      }
      return true;
    } catch (error) {
      this.onSocketError?.({ shardId: shard.id, error: extractSocketError(error) });
      if (!isRotation) {
        if (method === "SUBSCRIBE") {
          for (const name of params) {
            if (shard.streams.has(name)) {
              shard.pendingSub.add(name);
            }
          }
        } else {
          for (const name of params) {
            if (!shard.streams.has(name)) {
              shard.pendingUnsub.add(name);
            }
          }
        }
      }
      return false;
    }
  }
}
