import { createProxiedWebSocket } from "./proxy-support.js";
import type { WebSocketLike } from "./market-feed.js";

export const DEFAULT_COMBINED_STREAM_MAX_STREAMS = 1_024;
export const DEFAULT_COMBINED_STREAM_CONTROL_PACE_MS = 250;
export const DEFAULT_COMBINED_STREAM_MAX_BATCH = 50;
export const DEFAULT_COMBINED_STREAM_MAX_LIFETIME_MS = 23 * 60 * 60 * 1_000;

export interface BinanceCombinedStreamMuxOptions {
  readonly url: string;
  readonly wsFactory?: (url: string) => WebSocketLike;
  readonly maxStreamsPerConnection?: number;
  readonly controlPaceMs?: number;
  readonly maxStreamsPerControlFrame?: number;
  readonly maxConnectionLifetimeMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly now?: () => number;
  readonly explicitProxyUrl?: string | null;
  readonly onSocketError?: (info: { readonly shardId: number; readonly error: unknown }) => void;
  readonly onReconnect?: (info: {
    readonly shardId: number;
    readonly attempt: number;
    readonly streamNames: readonly string[];
  }) => void;
}

type StreamDataListener = (data: unknown) => void;

interface MuxShard {
  readonly id: number;
  readonly streams: Map<string, Set<StreamDataListener>>;
  readonly pendingSub: Set<string>;
  readonly pendingUnsub: Set<string>;
  socket: WebSocketLike | null;
  rotatingSocket: WebSocketLike | null;
  rotationPending: boolean;
  socketOpen: boolean;
  controlTimer: ReturnType<typeof setTimeout> | null;
  lifetimeTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  lastControlSentTs: number;
  reconnectAttempt: number;
  nextMsgId: number;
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
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly now: () => number;
  private readonly onSocketError?: (info: { readonly shardId: number; readonly error: unknown }) => void;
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
    this.reconnectBaseMs = Math.max(1, options.reconnectBaseMs ?? 200);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 15_000);
    this.now = options.now ?? (() => Date.now());
    this.onSocketError = options.onSocketError;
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
      this.shards.find((s) => !s.disposed && s.streams.size < this.maxStreamsPerConnection);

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
      socket: null,
      rotatingSocket: null,
      rotationPending: false,
      socketOpen: false,
      controlTimer: null,
      lifetimeTimer: null,
      reconnectTimer: null,
      lastControlSentTs: 0,
      reconnectAttempt: 0,
      nextMsgId: 1,
      disposed: false,
    };
  }

  private clearShardTimers(shard: MuxShard): void {
    if (shard.controlTimer !== null) {
      clearTimeout(shard.controlTimer);
      shard.controlTimer = null;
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
    this.clearShardTimers(shard);
    const sockets = [shard.socket, shard.rotatingSocket];
    shard.socket = null;
    shard.rotatingSocket = null;
    shard.socketOpen = false;
    shard.pendingSub.clear();
    shard.pendingUnsub.clear();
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

  private connectShardSocket(shard: MuxShard, isRotation: boolean): void {
    if (shard.disposed || this.closed || shard.streams.size === 0) {
      return;
    }
    const socket = this.wsFactory(this.url);
    if (isRotation) {
      shard.rotatingSocket = socket;
    } else {
      shard.socket = socket;
      shard.socketOpen = false;
    }

    const handleOpen = (): void => {
      if (shard.disposed || this.closed) {
        try {
          socket.close();
        } catch {
          // Ignore close error
        }
        return;
      }

      if (isRotation && shard.rotatingSocket === socket) {
        const oldSocket = shard.socket;
        shard.socket = socket;
        shard.rotatingSocket = null;
        shard.rotationPending = false;
        shard.socketOpen = true;
        shard.reconnectAttempt = 0;
        shard.pendingUnsub.clear();
        shard.pendingSub.clear();
        // Send ONLY the first chunk immediately and pace remaining chunks via controlPaceMs
        const allStreams = Array.from(shard.streams.keys());
        if (allStreams.length > 0) {
          const firstChunk = allStreams.slice(0, this.maxStreamsPerControlFrame);
          for (const name of allStreams.slice(this.maxStreamsPerControlFrame)) {
            shard.pendingSub.add(name);
          }
          this.sendControlFrame(shard, socket, "SUBSCRIBE", firstChunk);
          if (shard.pendingSub.size > 0) {
            this.scheduleControlFlush(shard);
          }
        }
        this.armLifetimeTimer(shard);
        if (oldSocket && oldSocket !== socket) {
          try {
            oldSocket.close();
          } catch {
            // Ignore close error on retired socket
          }
        }
        return;
      }

      if (shard.socket !== socket) return;
      const wasReconnect = shard.reconnectAttempt > 0;
      const reconnectAttemptNum = shard.reconnectAttempt;
      shard.socketOpen = true;
      shard.reconnectAttempt = 0;
      for (const streamName of shard.streams.keys()) {
        shard.pendingSub.add(streamName);
      }
      shard.pendingUnsub.clear();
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
      if (shard.disposed || this.closed) return;
      try {
        const msgEvent = event as { data?: unknown };
        const parsed = parseCombinedJson(msgEvent?.data);
        if (!parsed || typeof parsed !== "object") return;
        const envelope = parsed as { stream?: unknown; data?: unknown };
        if (typeof envelope.stream !== "string" || envelope.data === undefined) return;
        const listeners = shard.streams.get(envelope.stream);
        if (!listeners || listeners.size === 0) return;
        for (const listener of listeners) {
          try {
            listener(envelope.data);
          } catch {
            // Isolate individual stream consumer errors
          }
        }
      } catch {
        // Ignore malformed combined stream frame
      }
    };

    const handleCloseOrError = (event: unknown): void => {
      if (shard.disposed || this.closed) return;
      if (shard.rotatingSocket === socket) {
        shard.rotatingSocket = null;
        shard.rotationPending = true;
        this.onSocketError?.({ shardId: shard.id, error: event });
        if (shard.streams.size > 0 && shard.reconnectTimer === null) {
          this.scheduleReconnect(shard);
        }
        return;
      }
      if (shard.socket !== socket) return;
      shard.socket = null;
      shard.socketOpen = false;
      this.onSocketError?.({ shardId: shard.id, error: event });
      if (shard.lifetimeTimer !== null) {
        clearTimeout(shard.lifetimeTimer);
        shard.lifetimeTimer = null;
      }
      if (shard.streams.size > 0 && shard.reconnectTimer === null) {
        this.scheduleReconnect(shard);
      }
    };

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

  private flushControlQueue(shard: MuxShard): void {
    if (shard.disposed || this.closed || !shard.socketOpen || shard.socket === null) {
      return;
    }
    if (shard.pendingSub.size > 0) {
      const batch = Array.from(shard.pendingSub).slice(0, this.maxStreamsPerControlFrame);
      for (const name of batch) {
        shard.pendingSub.delete(name);
      }
      this.sendControlFrame(shard, shard.socket, "SUBSCRIBE", batch);
    } else if (shard.pendingUnsub.size > 0) {
      const batch = Array.from(shard.pendingUnsub).slice(0, this.maxStreamsPerControlFrame);
      for (const name of batch) {
        shard.pendingUnsub.delete(name);
      }
      this.sendControlFrame(shard, shard.socket, "UNSUBSCRIBE", batch);
    }
    if (shard.pendingSub.size > 0 || shard.pendingUnsub.size > 0) {
      this.scheduleControlFlush(shard);
    }
  }

  private sendControlFrame(
    shard: MuxShard,
    socket: WebSocketLike,
    method: "SUBSCRIBE" | "UNSUBSCRIBE",
    params: readonly string[],
  ): void {
    if (params.length === 0 || typeof socket.send !== "function") {
      return;
    }
    const payload = JSON.stringify({
      method,
      params,
      id: shard.nextMsgId++,
    });
    shard.lastControlSentTs = this.now();
    try {
      socket.send(payload);
    } catch {
      // If send fails, re-queue streams for next reconnect
      if (method === "SUBSCRIBE") {
        for (const name of params) {
          if (shard.streams.has(name)) {
            shard.pendingSub.add(name);
          }
        }
      }
    }
  }
}
