import type { WebSocketLike } from "./market-feed.js";
import { UnsupportedDerivativeChannelError } from "./health-probes.js";

export interface OkxIndexTicker {
  readonly symbol?: string;
  readonly timestamp?: number;
  readonly indexPrice?: string | number;
  readonly info?: { readonly instId?: string; readonly idxPx?: string; readonly ts?: string };
}

interface Reader {
  deliver(ticker: OkxIndexTicker): void;
  fail(error: Error): void;
}

interface Channel {
  readonly readers: Set<Reader>;
  readonly id: string;
  lastUpdate: number;
}

// OKX may go one minute between index updates when the price stays unchanged.
const INDEX_STALE_MS = 75_000;
const MAX_PENDING_INDEX_TICKS = 256;

/** Index IDs are exchange underlyings. They need not resolve to spot markets. */
export class OkxIndexTickers {
  private readonly channels = new Map<string, Channel>();
  private socket: WebSocketLike | null = null;
  private heartbeat?: ReturnType<typeof setInterval>;
  private open = false;
  private nextId = 0;

  constructor(
    private readonly connect: () => WebSocketLike,
    private readonly keepAliveMs: number,
    private readonly maxMisses: number,
  ) {}

  subscribe(instId: string, signal: AbortSignal): () => Promise<OkxIndexTicker> {
    if (!this.socket) this.start();
    const existing = this.channels.get(instId);
    const channel = existing ?? { readers: new Set<Reader>(), id: String(++this.nextId), lastUpdate: Date.now() };
    // Derivative ticks are replayable, so never coalesce them like market snapshots.
    const unread: OkxIndexTicker[] = [];
    let pending: PromiseWithResolvers<OkxIndexTicker> | undefined;
    let failure: Error | undefined;
    const reader: Reader = {
      deliver(ticker) {
        if (failure) return;
        if (pending) {
          pending.resolve(ticker);
          pending = undefined;
        } else if (unread.length < MAX_PENDING_INDEX_TICKS) {
          unread.push(ticker);
        } else {
          reader.fail(new Error(`OKX index-tickers ${instId} consumer overflow`));
        }
      },
      fail(error) {
        failure = error;
        pending?.reject(error);
        pending = undefined;
      },
    };
    channel.readers.add(reader);
    signal.addEventListener("abort", () => {
      channel.readers.delete(reader);
      if (channel.readers.size || this.channels.get(instId) !== channel) return;
      this.channels.delete(instId);
      if (this.open) this.send("unsubscribe", instId, String(++this.nextId));
      if (!this.channels.size) this.close();
    }, { once: true });
    if (!existing) {
      this.channels.set(instId, channel);
      if (this.open) this.send("subscribe", instId, channel.id);
    }
    return async () => {
      const tick = unread.shift();
      if (tick) return tick;
      if (failure) throw failure;
      pending ??= Promise.withResolvers<OkxIndexTicker>();
      return pending.promise;
    };
  }

  private start(): void {
    const socket = this.connect();
    if (!socket.send) {
      socket.close();
      throw new Error("OKX index-tickers requires a writable socket");
    }
    this.socket = socket;
    let missed = 0;
    this.heartbeat = setInterval(() => {
      if (missed >= this.maxMisses) {
        this.close(new Error("OKX index-tickers heartbeat timeout"));
        return;
      }
      missed++;
      if (!this.open) return;
      this.write("ping");
      const now = Date.now();
      for (const [instId, channel] of this.channels) {
        if (now - channel.lastUpdate < INDEX_STALE_MS) continue;
        const error = new Error(`OKX index-tickers ${instId} data timeout`);
        for (const reader of channel.readers) reader.fail(error);
      }
    }, this.keepAliveMs);
    this.heartbeat.unref();
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      missed = 0;
      this.open = true;
      for (const [instId, channel] of this.channels) {
        channel.lastUpdate = Date.now();
        this.send("subscribe", instId, channel.id);
      }
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      missed = 0;
      const raw = (event as { data?: unknown }).data;
      if (typeof raw !== "string" || raw === "pong") return;
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      if (frame?.event === "error") {
        const requested = frame.id != null
          ? [...this.channels].find(([, channel]) => channel.id === String(frame.id))?.[0]
          : frame.arg?.instId ?? /instId:\s*([A-Z0-9-]+)/i.exec(String(frame.msg))?.[1];
        // Late acknowledgements for a retired request must not affect a new reader.
        if (frame.id != null && !requested) return;
        const message = `OKX index-tickers ${frame.code}: ${frame.msg}`;
        if (!requested) {
          this.close(new Error(message));
          return;
        }
        const channel = this.channels.get(requested);
        if (!channel) return;
        this.channels.delete(requested);
        const error = String(frame.code) === "60018"
          ? new UnsupportedDerivativeChannelError(message)
          : new Error(message);
        for (const reader of channel.readers) reader.fail(error);
        if (!this.channels.size) this.close();
        return;
      }
      if (frame?.arg?.channel !== "index-tickers" || !Array.isArray(frame.data)) return;
      const channel = this.channels.get(frame.arg.instId);
      if (!channel) return;
      for (const info of frame.data) {
        if (!info || info.instId !== frame.arg.instId) continue;
        channel.lastUpdate = Date.now();
        for (const reader of channel.readers) reader.deliver({ info });
      }
    });
    const disconnected = () => {
      if (this.socket === socket) this.close(new Error("OKX index-tickers disconnected"));
    };
    socket.addEventListener("error", disconnected);
    socket.addEventListener("close", disconnected);
  }

  private send(op: "subscribe" | "unsubscribe", instId: string, id: string): void {
    this.write(JSON.stringify({ id, op, args: [{ channel: "index-tickers", instId }] }));
  }

  private write(data: string): void {
    try {
      this.socket?.send?.(data);
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  close(error = new Error("OKX index-tickers closed")): void {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    const socket = this.socket;
    this.socket = null;
    this.open = false;
    for (const channel of this.channels.values()) {
      for (const reader of channel.readers) reader.fail(error);
    }
    this.channels.clear();
    try {
      socket?.close();
    } catch {
      socket?.terminate?.();
    }
  }
}
