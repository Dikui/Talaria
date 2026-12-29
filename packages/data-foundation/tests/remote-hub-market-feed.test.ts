/**
 * Self-contained tests for RemoteHubMarketFeed backed by an in-file RFC 6455 HTTP/WS stub Hub.
 * Zero dependency on apps/market-hub or its build artifacts.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  isInstrumentAlertsPaused,
  type BarRecord,
  type DerivativeRecord,
  type FeedStreamStatus,
  type Instrument,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type SystemAnomalyRecord,
} from "@talaria/types";
import {
  DEFAULT_INSTRUMENTS,
  HUB_API_PATHS,
  HUB_WS_PATH,
  RemoteHubMarketFeed,
  formatBarChannel,
  formatDerivativeChannel,
  formatTickersChannel,
  normalizeHubEndpoints,
  type HubClientFrame,
  type HubHealthResponse,
  type HubServerFrame,
  type HubVenueHealth,
  type RemoteHubResumeResetEvent,
  type WebSocketLike,
} from "../src/feeds-entry.js";
import { TalariaDataFoundation } from "../src/index.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TOKEN = "remote-hub-test-token-4242";
const BINANCE_ID = "BINANCE:BTC-USDT-PERP";
const OKX_ID = "OKX:BTC-USDT-PERP";
const BINANCE_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === BINANCE_ID)!;
const OKX_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === OKX_ID)!;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

interface StubWsConnection {
  readonly sendFrame: (frame: HubServerFrame) => void;
  readonly sendPing: () => void;
  readonly close: (code?: number) => void;
  readonly destroy: () => void;
  readonly subscriptions: Set<string>;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createRfc6455StubHub(options: {
  readonly authToken: string;
  readonly hubBootId?: string;
  readonly onHttp?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    defaultHandle: () => void,
  ) => void | Promise<void>;
  readonly onClientFrame?: (conn: StubWsConnection, frame: HubClientFrame) => void;
  readonly onUpgradeAuthorized?: (conn: StubWsConnection) => void;
}) {
  let hubBootId = options.hubBootId ?? "stub-boot-1";
  let headSeq = 0;
  let evictedThroughSeq = 0;
  const eventLog: Array<Extract<HubServerFrame, { type: "event" }>> = [];
  const connections = new Set<StubWsConnection>();
  const sockets = new Set<Duplex>();
  const httpRequests: string[] = [];
  const receivedFrames: HubClientFrame[] = [];
  let wsUpgradesAttempted = 0;

  const venueHealth: Record<string, HubVenueHealth> = {
    binance: {
      venue: "binance",
      status: "healthy",
      connected: true,
      activeStreams: 1,
      activeAnomalyCount: 0,
      degradedNotice: null,
    },
    okx: {
      venue: "okx",
      status: "healthy",
      connected: true,
      activeStreams: 1,
      activeAnomalyCount: 0,
      degradedNotice: null,
    },
  };

  let historicalBars: BarRecord[] = [];
  let historicalDerivatives: DerivativeRecord[] = [];
  let tickerSnapshots: MarketTickerSnapshot[] = [
    {
      instrumentId: BINANCE_ID,
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      contractType: "perpetual",
      lastPrice: assertDecimalStr("95500.12345"),
      priceChangePct24h: assertDecimalStr("1.5"),
      quoteVolume24h: assertDecimalStr("123456789.01"),
      tsEvent: 1_700_000_000_000,
      tsAvailable: 1_700_000_000_500,
    },
  ];

  const isAuthorized = (req: IncomingMessage): boolean =>
    req.headers.authorization === `Bearer ${options.authToken}`;

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    const raw = JSON.stringify(body);
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(raw);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    httpRequests.push(`${url.pathname}${url.search}`);

    const defaultHandle = (): void => {
      if (!isAuthorized(req)) {
        sendJson(res, 401, {
          error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
        });
        return;
      }
      if (url.pathname === HUB_API_PATHS.health) {
        const statuses = Object.values(venueHealth).map((v) => v.status);
        const overall = statuses.every((s) => s === "unhealthy")
          ? "unhealthy"
          : statuses.some((s) => s !== "healthy")
            ? "degraded"
            : "healthy";
        const body: HubHealthResponse = {
          ok: overall !== "unhealthy",
          status: overall,
          hubBootId,
          minSeq: eventLog.length > 0 ? eventLog[0]!.seq : 0,
          headSeq,
          retentionMs: 48 * 60 * 60 * 1_000,
          bufferedEvents: eventLog.length,
          uptimeMs: 1_000,
          wsClients: connections.size,
          venues: { ...venueHealth },
          updatedTs: Date.now(),
        };
        sendJson(res, 200, body);
        return;
      }
      if (url.pathname === HUB_API_PATHS.instruments) {
        const venue = url.searchParams.get("venue")?.toLowerCase();
        const instruments = DEFAULT_INSTRUMENTS.filter(
          (i) => !venue || i.venue.toLowerCase() === venue,
        );
        sendJson(res, 200, {
          ...(venue ? { venue } : {}),
          instruments,
          updatedTs: Date.now(),
        });
        return;
      }
      if (url.pathname === HUB_API_PATHS.bars) {
        const instrumentId = url.searchParams.get("instrumentId") ?? "";
        const timeframe = url.searchParams.get("timeframe") ?? "1m";
        const sinceTsRaw = url.searchParams.get("sinceTs");
        const sinceTs = sinceTsRaw ? Number.parseInt(sinceTsRaw, 10) : 0;
        const bars = historicalBars.filter(
          (b) => b.instrumentId === instrumentId && b.timeframe === timeframe && b.tsEvent >= sinceTs,
        );
        sendJson(res, 200, {
          instrumentId,
          timeframe,
          bars,
          coveredRanges: [],
          degraded: false,
          updatedTs: Date.now(),
        });
        return;
      }
      if (url.pathname === HUB_API_PATHS.derivatives) {
        const instrumentId = url.searchParams.get("instrumentId") ?? "";
        const kindsParam = url.searchParams.get("kinds") ?? "";
        const kinds = kindsParam ? kindsParam.split(",") : ["funding_rate", "mark_price", "index_price"];
        const sinceTsRaw = url.searchParams.get("sinceTs");
        const sinceTs = sinceTsRaw ? Number.parseInt(sinceTsRaw, 10) : 0;
        const derivatives = historicalDerivatives.filter(
          (d) =>
            d.instrumentId === instrumentId &&
            kinds.includes(d.kind) &&
            d.tsEvent >= sinceTs,
        );
        sendJson(res, 200, {
          instrumentId,
          kinds,
          derivatives,
          degraded: false,
          updatedTs: Date.now(),
        });
        return;
      }
      if (url.pathname === HUB_API_PATHS.tickers) {
        const venue = (url.searchParams.get("venue") ?? "").toLowerCase();
        sendJson(res, 200, {
          venue,
          tickers: tickerSnapshots.filter((t) => t.venue.toLowerCase() === venue),
          updatedTs: Date.now(),
        });
        return;
      }
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
    };

    if (options.onHttp) {
      void options.onHttp(req, res, url, defaultHandle);
      return;
    }
    defaultHandle();
  });

  server.on("upgrade", (req, socket) => {
    wsUpgradesAttempted += 1;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== HUB_WS_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isAuthorized(req)) {
      const body = JSON.stringify({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
      });
      socket.write(
        `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    sockets.add(socket);
    const conn: StubWsConnection = {
      subscriptions: new Set(),
      sendFrame(frame) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(frame), "utf8")));
        }
      },
      sendPing() {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0x9, Buffer.from("srv-ping")));
        }
      },
      close(code = 1000) {
        if (!socket.destroyed) {
          const payload = Buffer.allocUnsafe(2);
          payload.writeUInt16BE(code, 0);
          socket.write(encodeWsFrame(0x8, payload));
          socket.end();
        }
      },
      destroy() {
        socket.destroy();
      },
    };
    connections.add(conn);

    let buffer = Buffer.alloc(0);
    const handleDecodedFrame = (opcode: number, payload: Buffer): void => {
      if (opcode === 0x8) {
        conn.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0xa, payload));
        }
        return;
      }
      if (opcode !== 0x1) {
        return;
      }
      const parsed = JSON.parse(payload.toString("utf8")) as HubClientFrame;
      receivedFrames.push(parsed);
      if (options.onClientFrame) {
        options.onClientFrame(conn, parsed);
        return;
      }
      if (parsed.type === "subscribe") {
        for (const ch of parsed.channels) conn.subscriptions.add(ch);
      } else if (parsed.type === "unsubscribe") {
        for (const ch of parsed.channels) conn.subscriptions.delete(ch);
      } else if (parsed.type === "resume") {
        if (parsed.hubBootId !== hubBootId || parsed.lastSeq > headSeq) {
          conn.sendFrame({
            type: "resume_reset",
            reason: "boot_mismatch",
            hubBootId,
            headSeq,
          });
          return;
        }
        if (parsed.lastSeq < evictedThroughSeq) {
          conn.sendFrame({
            type: "resume_reset",
            reason: "seq_evicted",
            hubBootId,
            headSeq,
          });
          return;
        }
        for (const ch of parsed.channels) conn.subscriptions.add(ch);
        const chSet = new Set(parsed.channels);
        conn.sendFrame({
          type: "replay_start",
          hubBootId,
          fromSeq: parsed.lastSeq + 1,
          toSeq: headSeq,
        });
        for (const ev of eventLog) {
          if (ev.seq > parsed.lastSeq && ev.seq <= headSeq && chSet.has(ev.channel)) {
            conn.sendFrame(ev);
          }
        }
        conn.sendFrame({ type: "replay_complete", hubBootId, headSeq });
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0]!;
        const b1 = buffer[1]!;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskOffset = offset;
        if (masked) offset += 4;
        if (buffer.length < offset + payloadLen) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        if (masked) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] = payload[i]! ^ buffer[maskOffset + (i & 3)]!;
          }
        }
        buffer = buffer.subarray(offset + payloadLen);
        handleDecodedFrame(opcode, payload);
      }
    });

    const onEnd = (): void => {
      connections.delete(conn);
      sockets.delete(socket);
    };
    socket.once("close", onEnd);
    socket.once("error", onEnd);

    if (options.onUpgradeAuthorized) {
      options.onUpgradeAuthorized(conn);
    } else {
      conn.sendFrame({ type: "welcome", hubBootId, headSeq });
      conn.sendFrame({ type: "health", venues: { ...venueHealth } });
    }
  });

  return {
    get wsUpgradesAttempted() {
      return wsUpgradesAttempted;
    },
    get httpRequests() {
      return httpRequests;
    },
    get receivedFrames() {
      return receivedFrames;
    },
    get connections() {
      return [...connections];
    },
    get hubBootId() {
      return hubBootId;
    },
    get headSeq() {
      return headSeq;
    },
    setHubBootId(next: string) {
      hubBootId = next;
    },
    setEvictedThroughSeq(next: number) {
      evictedThroughSeq = next;
    },
    setHistoricalBars(bars: BarRecord[]) {
      historicalBars = bars;
    },
    setHistoricalDerivatives(rows: DerivativeRecord[]) {
      historicalDerivatives = rows;
    },
    setVenueHealth(venue: string, state: HubVenueHealth) {
      venueHealth[venue] = state;
    },
    emitEvent(channel: string, tsAvailable: number, payload: unknown, replayable = true) {
      const seq = replayable ? (headSeq += 1) : 0;
      const frame: Extract<HubServerFrame, { type: "event" }> = {
        type: "event",
        seq,
        channel,
        tsAvailable,
        payload,
        ...(replayable ? {} : { replayable: false }),
      };
      if (replayable) {
        eventLog.push(frame);
      }
      for (const conn of connections) {
        if (conn.subscriptions.has(channel)) {
          conn.sendFrame(frame);
        }
      }
      return frame;
    },
    async listen(): Promise<{ baseUrl: string; wsUrl: string }> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Stub hub failed to bind");
      }
      return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}${HUB_WS_PATH}`,
      };
    },
    async close(): Promise<void> {
      for (const s of [...sockets]) {
        s.destroy();
      }
      sockets.clear();
      connections.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createRecordingHealthReporter() {
  const active = new Map<string, SystemAnomalyRecord>();
  const history: Array<{ action: "report" | "resolve"; code: string; venue?: string; streamKey?: string }> = [];
  let seq = 0;

  return {
    active,
    history,
    listActive: () => [...active.values()],
    reporter: {
      reportAnomaly(input: Parameters<import("@talaria/types").HealthReporter["reportAnomaly"]>[0]) {
        const key = `${input.code}|${input.venue ?? ""}|${input.streamKey ?? ""}`;
        seq += 1;
        const record: SystemAnomalyRecord = {
          anomalyId: `a-${seq}`,
          fingerprint: key,
          code: input.code,
          category: input.category,
          severity: input.severity,
          status: "active",
          sourceLayer: input.sourceLayer,
          message: input.message,
          ...(input.venue ? { venue: input.venue } : {}),
          ...(input.instrumentId ? { instrumentId: input.instrumentId } : {}),
          ...(input.streamKey ? { streamKey: input.streamKey } : {}),
          occurrenceCount: 1,
          firstSeenTs: input.ts ?? 0,
          lastSeenTs: input.ts ?? 0,
        };
        active.set(key, record);
        history.push({ action: "report", code: input.code, venue: input.venue, streamKey: input.streamKey });
        return record;
      },
      resolveAnomaly(input: Parameters<import("@talaria/types").HealthReporter["resolveAnomaly"]>[0]) {
        for (const [key, rec] of [...active.entries()]) {
          if (
            (!input.code || rec.code === input.code) &&
            (!input.venue || rec.venue === input.venue) &&
            (!input.streamKey || rec.streamKey === input.streamKey)
          ) {
            active.delete(key);
            history.push({ action: "resolve", code: rec.code, venue: rec.venue, streamKey: rec.streamKey });
          }
        }
      },
      recordComponentCheck() {},
    },
  };
}

function makeBar(
  instrumentId: string,
  tsEvent: number,
  close: string,
  isClosed = true,
  tsAvailable = tsEvent + 500,
): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("42.5"),
    quoteVolume: assertDecimalStr("4037500.12"),
    isClosed,
  };
}

function makeTick(
  instrumentId: string,
  tsEvent: number,
  close: string,
  isClosed = true,
  tsAvailable = tsEvent + 500,
): MarketTickEvent {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable,
    bar: makeBar(instrumentId, tsEvent, close, isClosed, tsAvailable),
    isBarClosed: isClosed,
  };
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

class ControlledSocket implements WebSocketLike {
  readyState = 0;
  pings = 0;
  terminated = false;
  closed = false;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: "open" | "message" | "error" | "close" | "pong", listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: "open" | "message" | "error" | "close" | "pong", listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {
    this.pings += 1;
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.readyState = 3;
    this.emit("close", { code: 1006, reason: "terminated" });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  welcome(): void {
    this.open();
    this.emit("message", {
      data: JSON.stringify({ type: "welcome", hubBootId: "b1", headSeq: 0 }),
    });
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function controlledSubscription(options: { available?: () => boolean; hubUrl?: string } = {}) {
  vi.useFakeTimers();
  cleanups.push(() => { vi.useRealTimers(); });
  const sockets: ControlledSocket[] = [];
  const health = createRecordingHealthReporter();
  const report = vi.spyOn(health.reporter, "reportAnomaly");
  const feed = new RemoteHubMarketFeed({
    hubUrl: options.hubUrl ?? "http://127.0.0.1:8787",
    authToken: TOKEN,
    health: health.reporter,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ venues: {} }) }),
    wsFactory: () => {
      if (options.available?.() === false) throw new Error("connection refused");
      const socket = new ControlledSocket();
      sockets.push(socket);
      return socket;
    },
  });
  cleanups.push(() => feed.close());
  const ac = new AbortController();
  const reader = feed.streamBars(BINANCE_BTC, "1m", ac.signal)[Symbol.asyncIterator]();
  const pending = reader.next();
  return { feed, sockets, health, report, unsubscribe: () => { ac.abort(); return pending; } };
}

describe("RemoteHubMarketFeed", () => {
  it("retires the shared outage when its last subscription is removed", async () => {
    const { sockets, health, unsubscribe } = controlledSubscription();
    sockets[0]!.welcome();
    sockets[0]!.terminate();
    await unsubscribe();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(health.listActive()).toEqual([]);
    expect(sockets).toHaveLength(1);
  });

  it("resumes promptly when a local tunnel returns between exponential retries", async () => {
    let available = true;
    const { sockets, report } = controlledSubscription({ available: () => available });
    sockets[0]!.welcome();
    available = false;
    sockets[0]!.terminate();
    await vi.advanceTimersByTimeAsync(16_000);
    available = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.welcome();
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ type: "resume" });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["http://127.0.0.1:8787", 60_000, 20],
    ["https://hub.example.com", 29_999, 5],
  ] as const)("bounds retries during an extended outage of %s", async (hubUrl, duration, max) => {
    const available = vi.fn(() => false);
    controlledSubscription({ available, hubUrl });
    await vi.advanceTimersByTimeAsync(duration);
    expect(available.mock.calls.length).toBeLessThanOrEqual(max);
    expect(available.mock.calls.length).toBeGreaterThan(1);
  });

  it("reports a pong timeout once with jitter suppression and waits for replay to recover", async () => {
    const { feed, sockets, health, report } = controlledSubscription();
    sockets[0]!.welcome();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets[0]!.terminated).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({
      code: "HUB_CONNECTION_LOST", severity: "error", transient: true,
    }));
    await vi.advanceTimersByTimeAsync(1_000);
    sockets[1]!.welcome();
    await feed.fetchHubHealth();
    expect(health.listActive().map((a) => a.code)).toEqual(["HUB_CONNECTION_LOST"]);
    sockets[1]!.emit("message", {
      data: JSON.stringify({ type: "replay_complete", hubBootId: "b1", headSeq: 0 }),
    });
    expect(health.listActive()).toHaveLength(0);
  });

  it.each(["connecting", "waiting for welcome", "waiting for replay"])(
    "recovers a stuck socket while %s even without a close event", async (phase) => {
      const { sockets, feed } = controlledSubscription();
      if (phase === "waiting for welcome") sockets[0]!.open();
      if (phase === "waiting for replay") {
        sockets[0]!.welcome();
        sockets[0]!.terminate();
        await vi.advanceTimersByTimeAsync(1_000);
        sockets[1]!.welcome();
      }
      const stalled = sockets.at(-1)!;
      await vi.advanceTimersByTimeAsync(13_000);
      expect(stalled.terminated).toBe(true);
      expect(sockets.at(-1)).not.toBe(stalled);
      stalled.welcome();
      expect(feed.isConnected).toBe(false);
    },
  );

  it("allows recovery of an individually silent channel on a working Hub connection", async () => {
    const { feed, sockets } = controlledSubscription();
    sockets[0]!.welcome();
    expect(feed.probeBarConnection(BINANCE_BTC, "1m")).toBe(false);
    sockets[0]!.terminate();
    expect(feed.probeBarConnection(BINANCE_BTC, "1m")).toBe(true);
  });

  it("normalizes Hub URLs and rejects invalid protocols or embedded credentials", () => {
    expect(normalizeHubEndpoints("https://hub.example.com")).toEqual({
      httpBaseUrl: "https://hub.example.com",
      wsUrl: "wss://hub.example.com/ws/stream",
    });
    expect(normalizeHubEndpoints("wss://hub.example.com:8787/ws/stream")).toEqual({
      httpBaseUrl: "https://hub.example.com:8787",
      wsUrl: "wss://hub.example.com:8787/ws/stream",
    });
    expect(normalizeHubEndpoints("http://127.0.0.1:9000/")).toEqual({
      httpBaseUrl: "http://127.0.0.1:9000",
      wsUrl: "ws://127.0.0.1:9000/ws/stream",
    });
    expect(() => normalizeHubEndpoints("ftp://hub.example.com")).toThrow(/protocol/i);
    expect(() => normalizeHubEndpoints("https://user:pass@hub.example.com")).toThrow(/credentials/i);
  });

  it("reports a rejected index to its reader while a shared mark feed stays live", async () => {
    const stub = createRfc6455StubHub({ authToken: TOKEN });
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());
    const feed = new RemoteHubMarketFeed({ hubUrl: baseUrl, authToken: TOKEN });
    cleanups.push(() => feed.close());
    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const index = feed.streamDerivatives(OKX_BTC, ["index_price"], ac.signal)[Symbol.asyncIterator]();
    const mixed = feed.streamDerivatives(OKX_BTC, ["mark_price", "index_price"], ac.signal)[Symbol.asyncIterator]();
    const rejected = index.next().catch((error: Error) => error.name);
    const mark = mixed.next();
    await waitForCondition(() => stub.connections[0]?.subscriptions.size === 2);
    stub.connections[0]!.sendFrame({
      type: "health",
      venues: { okx: {
        venue: "okx", status: "healthy", connected: true, activeStreams: 1,
        activeAnomalyCount: 0, degradedNotice: null,
        unsupportedChannels: [formatDerivativeChannel(OKX_ID, "index_price")],
      } },
    });
    const ts = Date.now();
    stub.emitEvent(formatDerivativeChannel(OKX_ID, "mark_price"), ts, {
      instrumentId: OKX_ID, kind: "mark_price", tsEvent: ts, tsAvailable: ts, value: "92001.5",
    });
    expect((await mark).value).toMatchObject({ kind: "mark_price", value: "92001.5" });
    ac.abort();
    expect(await rejected).toBe("UnsupportedDerivativeChannelError");
    await mixed.return?.();
  });

  it("multiplexes concurrent subscriptions over one authenticated WSS connection and preserves DecimalStr across HTTP & live", async () => {
    const baseTs = 1_700_000_000_000;
    const stub = createRfc6455StubHub({ authToken: TOKEN });
    stub.setHistoricalBars([makeBar(BINANCE_ID, baseTs, "95123.45678901", true, baseTs + 1_000)]);
    stub.setHistoricalDerivatives([
      {
        instrumentId: BINANCE_ID,
        kind: "funding_rate",
        tsEvent: baseTs,
        tsAvailable: baseTs + 1_000,
        value: assertDecimalStr("0.00012345"),
      },
    ]);
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const health = createRecordingHealthReporter();
    const feed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      health: health.reporter,
    });
    cleanups.push(() => feed.close());

    const discovered = await feed.discoverInstruments("binance");
    expect(discovered.some((i) => i.instrumentId === BINANCE_ID)).toBe(true);

    const barsMeta = await feed.fetchHistoricalBarsWithMeta(BINANCE_BTC, "1m");
    expect(barsMeta.bars[0]?.close).toBe("95123.45678901");

    const derivs = await feed.fetchHistoricalDerivatives(BINANCE_BTC, ["funding_rate"]);
    expect(derivs[0]?.value).toBe("0.00012345");

    const tickers = await feed.fetchMarketTickerSnapshots("binance");
    expect(tickers[0]?.lastPrice).toBe("95500.12345");

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const gotBars: MarketTickEvent[] = [];
    const gotDerivs: DerivativeRecord[] = [];
    const gotTickers: MarketTickerSnapshot[] = [];

    const barLoop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        gotBars.push(tick);
      }
    })();
    const derivLoop = (async () => {
      for await (const rec of feed.streamDerivatives(OKX_BTC, ["funding_rate"], ac.signal)) {
        gotDerivs.push(rec);
      }
    })();
    const tickerLoop = (async () => {
      for await (const batch of feed.streamMarketTickers("binance", ac.signal)) {
        gotTickers.push(...batch);
      }
    })();

    await waitForCondition(() => feed.isConnected && stub.connections.length === 1);
    await waitForCondition(() => stub.connections[0]!.subscriptions.size === 3);
    expect((await feed.fetchHubHealth()).wsClients).toBe(1);

    stub.emitEvent(
      formatBarChannel(BINANCE_ID, "1m"),
      baseTs + 60_500,
      makeTick(BINANCE_ID, baseTs + 60_000, "95200.0001", true),
    );
    stub.emitEvent(formatDerivativeChannel(OKX_ID, "funding_rate"), baseTs + 60_200, {
      instrumentId: OKX_ID,
      kind: "funding_rate",
      tsEvent: baseTs + 60_000,
      tsAvailable: baseTs + 60_200,
      value: assertDecimalStr("-0.00025"),
    });
    stub.emitEvent(formatTickersChannel("binance"), baseTs + 60_300, [
      {
        instrumentId: BINANCE_ID,
        venue: "binance",
        symbol: "BTC/USDT:USDT",
        contractType: "perpetual",
        lastPrice: assertDecimalStr("95201.5"),
        priceChangePct24h: assertDecimalStr("2.1"),
        quoteVolume24h: assertDecimalStr("999999.99"),
        tsEvent: baseTs + 60_000,
        tsAvailable: baseTs + 60_300,
      },
    ]);

    await waitForCondition(
      () => gotBars.length === 1 && gotDerivs.length === 1 && gotTickers.length === 1,
    );
    expect(gotBars[0]!.bar.close).toBe("95200.0001");
    expect(gotDerivs[0]!.value).toBe("-0.00025");
    expect(gotTickers[0]!.lastPrice).toBe("95201.5");
    expect(feed.lastSeq).toBe(3);

    ac.abort();
    await Promise.allSettled([barLoop, derivLoop, tickerLoop]);
  });

  it("resumes (hubBootId, lastSeq) after disconnect with zero duplicates/gaps and zero redundant HTTP bar fetches", async () => {
    const nowTs = 1_700_000_000_000;
    const ch = formatBarChannel(BINANCE_ID, "1m");
    const stub = createRfc6455StubHub({ authToken: TOKEN });
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const health = createRecordingHealthReporter();
    const feed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      health: health.reporter,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    cleanups.push(() => feed.close());

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const received: MarketTickEvent[] = [];
    const loop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        received.push(tick);
      }
    })();

    await waitForCondition(() => feed.isConnected && stub.connections.length === 1);
    await waitForCondition(() => stub.connections[0]!.subscriptions.has(ch));

    stub.emitEvent(ch, nowTs + 100, makeTick(BINANCE_ID, nowTs, "95001.1", true, nowTs + 100));
    await waitForCondition(() => received.length === 1 && feed.lastSeq === 1);

    // Force-drop TCP connection from server side.
    stub.connections[0]!.destroy();
    await waitForCondition(() => !feed.isConnected);

    for (const seqOffset of [2, 3, 4]) {
      const ts = nowTs + seqOffset * 60_000;
      stub.emitEvent(ch, ts + 100, makeTick(BINANCE_ID, ts, `9500${seqOffset}.2`, true, ts + 100));
    }

    // The last event advances the cursor before replay_complete clears the link alarm.
    await waitForCondition(
      () => received.length === 4 && feed.lastSeq === 4 && feed.isConnected && !feed.isReplaying,
    );
    expect(received.map((r) => r.bar.close)).toEqual(["95001.1", "95002.2", "95003.2", "95004.2"]);
    expect(stub.httpRequests.filter((p) => p.startsWith(HUB_API_PATHS.bars))).toHaveLength(0);
    expect(health.listActive().some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);

    ac.abort();
    await Promise.allSettled([loop]);
  });

  it("buffers live frames arriving during resume_reset HTTP backfill and drains in order with zero duplicates", async () => {
    const baseTs = 1_700_000_000_000;
    const ch = formatBarChannel(BINANCE_ID, "1m");
    let resolveBackfill!: () => void;
    let backfillStarted!: () => void;
    const backfillStartedPromise = new Promise<void>((resolve) => {
      backfillStarted = resolve;
    });
    let backfillBars: BarRecord[] = [];

    const stub = createRfc6455StubHub({
      authToken: TOKEN,
      onHttp: (req, res, url, defaultHandle) => {
        if (url.pathname === HUB_API_PATHS.bars) {
          backfillStarted();
          void new Promise<void>((resolve) => {
            resolveBackfill = resolve;
          }).then(() => {
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                instrumentId: BINANCE_ID,
                timeframe: "1m",
                bars: backfillBars,
                coveredRanges: [],
                degraded: false,
                updatedTs: baseTs + 10 * 60_000,
              }),
            );
          });
          return;
        }
        defaultHandle();
      },
    });
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const resets: RemoteHubResumeResetEvent[] = [];
    const feed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      onResumeReset: (ev) => resets.push(ev),
    });
    cleanups.push(() => feed.close());

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const received: MarketTickEvent[] = [];
    const loop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        received.push(tick);
      }
    })();

    await waitForCondition(() => feed.isConnected && stub.connections.length === 1);
    await waitForCondition(() => stub.connections[0]!.subscriptions.has(ch));

    // Initial bar T=0 arrives live.
    stub.emitEvent(ch, baseTs + 500, makeTick(BINANCE_ID, baseTs, "95000.0", true, baseTs + 500));
    await waitForCondition(() => received.length === 1 && feed.lastSeq === 1);

    // Prepare HTTP backfill bars T+1..T+9 (plus duplicate T+0) AND trigger seq_evicted reset.
    backfillBars = Array.from({ length: 10 }, (_, idx) =>
      makeBar(
        BINANCE_ID,
        baseTs + idx * 60_000,
        `9500${idx}.1`,
        true,
        baseTs + idx * 60_000 + 500,
      ),
    );
    // Include T+10 as well to verify duplicate suppression against latest watermark.
    const t10 = baseTs + 10 * 60_000;
    const t10Bar = makeBar(BINANCE_ID, t10, "95010.25", true, t10 + 500);
    backfillBars.push(t10Bar);

    const firstConn = stub.connections[0]!;
    stub.setEvictedThroughSeq(2);
    firstConn.destroy();

    await backfillStartedPromise;
    await waitForCondition(
      () =>
        resets.some((r) => r.reason === "seq_evicted") &&
        stub.connections.length === 1 &&
        stub.connections[0] !== firstConn,
    );
    const secondConn = stub.connections[0]!;
    await waitForCondition(() => secondConn.subscriptions.has(ch));

    // Live closed bar T+10 (duplicate of HTTP tail) AND T+11 arrive while HTTP backfill is still in-flight.
    stub.emitEvent(ch, t10 + 500, makeTick(BINANCE_ID, t10, "95010.25", true, t10 + 500));
    const t11 = baseTs + 11 * 60_000;
    stub.emitEvent(ch, t11 + 500, makeTick(BINANCE_ID, t11, "95011.5", true, t11 + 500));
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Neither T+10 nor T+11 should have been dispatched out-of-order yet.
    expect(received.map((r) => r.tsEvent)).toEqual([baseTs]);

    // Release HTTP backfill (returns T+0..T+10).
    resolveBackfill();

    await waitForCondition(() => received.length === 12);
    expect(received.map((r) => r.tsEvent)).toEqual(
      Array.from({ length: 12 }, (_, idx) => baseTs + idx * 60_000),
    );
    expect(received[10]!.bar.close).toBe("95010.25");
    expect(received[11]!.bar.close).toBe("95011.5");

    ac.abort();
    await Promise.allSettled([loop]);
  });

  it("keeps a failed standalone repair scoped to its instrument and retries it on resume", async () => {
    const start = 1_700_000_000_000;
    const channel = formatBarChannel(BINANCE_ID, "1m");
    const health = createRecordingHealthReporter();
    const sockets: ControlledSocket[] = [];
    let partial = true;
    const fetch = vi.fn(async (_url: string) => ({
      ok: true, status: 200,
      json: async () => ({
        bars: [
          makeBar(BINANCE_ID, start, "1.1", true, start + 700),
          makeBar(BINANCE_ID, start + 60_000, "1.2"),
          makeBar(BINANCE_ID, start + 120_000, "1.3"),
        ],
        degraded: partial,
      }),
    }));
    const feed = new RemoteHubMarketFeed({
      hubUrl: "http://localhost:8787", authToken: TOKEN, health: health.reporter, fetch,
      reconnectBaseMs: 25,
      wsFactory: () => {
        const socket = new ControlledSocket();
        sockets.push(socket);
        return socket;
      },
    });
    cleanups.push(() => feed.close());
    const received: string[] = [];
    const loop = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m")) received.push(tick.bar.close);
    })();
    const receive = (frame: HubServerFrame) => sockets.at(-1)!.emit("message", { data: JSON.stringify(frame) });
    sockets[0]!.welcome();
    receive({ type: "event", seq: 1, channel, tsAvailable: start + 500, payload: makeTick(BINANCE_ID, start, "1.0") });
    await waitForCondition(() => received.length === 1);
    sockets[0]!.terminate();
    await waitForCondition(() => sockets.length === 2);
    sockets[1]!.welcome();
    receive({ type: "resume_reset", hubBootId: "b1", headSeq: 2, reason: "seq_evicted" });
    receive({ type: "event", seq: 3, channel, tsAvailable: start + 120_500,
      payload: makeTick(BINANCE_ID, start + 120_000, "1.3") });
    await waitForCondition(() => received.length === 2);
    expect(received).toEqual(["1.0", "1.3"]);
    expect(health.listActive().map((a) => a.code)).toEqual(["HUB_BACKFILL_FAILED"]);
    expect(isInstrumentAlertsPaused(BINANCE_ID, health.listActive())).toBe(true);
    expect(isInstrumentAlertsPaused(OKX_ID, health.listActive())).toBe(false);
    partial = false;
    sockets[1]!.terminate();
    await waitForCondition(() => sockets.length === 3);
    sockets[2]!.welcome();
    receive({ type: "replay_start", hubBootId: "b1", fromSeq: 4, toSeq: 3 });
    receive({ type: "replay_complete", hubBootId: "b1", headSeq: 3 });
    await waitForCondition(() => received.length === 4);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("sinceTs")).toBe(String(start));
    expect(received).toEqual(["1.0", "1.3", "1.1", "1.2"]);
    expect(health.listActive()).toEqual([]);
    await feed.close();
    await loop;
  });

  it("cancels obsolete recovery when the last reader unsubscribes", async () => {
    const socket = new ControlledSocket();
    const request = Promise.withResolvers<AbortSignal>();
    const feed = new RemoteHubMarketFeed({
      hubUrl: "http://localhost:8787", authToken: TOKEN, wsFactory: () => socket,
      fetch: async (_url, init) => {
        request.resolve(init!.signal!);
        return new Promise<never>(() => {});
      },
    });
    cleanups.push(() => feed.close());
    const ac = new AbortController();
    const reader = feed.streamBars(BINANCE_BTC, "1m", ac.signal)[Symbol.asyncIterator]();
    const waiting = reader.next();
    socket.welcome();
    socket.emit("message", { data: JSON.stringify({
      type: "resume_reset", hubBootId: "b2", headSeq: 0, reason: "boot_mismatch",
    }) });
    const signal = await request.promise;
    expect(feed.probeBarConnection(BINANCE_BTC, "1m")).toBe(true);
    ac.abort();
    expect((await waiting).done).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(feed.probeBarConnection(BINANCE_BTC, "1m")).toBe(false);
  });

  it("shares the Hub HTTP cooldown across venues without probing health or pausing WSS", async () => {
    const health = createRecordingHealthReporter();
    let now = 100_000;
    const fetch = vi.fn(async () => now < 112_000
      ? {
          ok: false, status: 429, headers: new Headers({ "Retry-After": "12" }),
          text: async () => JSON.stringify({ error: { code: "HUB_RATE_LIMITED", message: "busy" } }),
          json: async () => ({}),
        }
      : { ok: true, status: 200, json: async () => ({ instruments: [] }) });
    const feed = new RemoteHubMarketFeed({
      hubUrl: "http://localhost:8787", authToken: TOKEN, health: health.reporter, fetch,
      now: () => now,
    });
    cleanups.push(() => feed.close());

    await expect(feed.fetchHistoricalBars(BINANCE_BTC, "1m")).rejects.toMatchObject({
      name: "RateLimitCooldownError", venue: "hub", retryUntilTs: 112_000,
    });
    now += 11_999;
    await expect(feed.discoverInstruments("okx")).rejects.toMatchObject({ retryUntilTs: 112_000 });
    await expect(feed.fetchHubHealth()).rejects.toMatchObject({ retryUntilTs: 112_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(health.listActive().map((a) => a.code)).toEqual(["HUB_RATE_LIMITED"]);
    expect(feed.isSharedLinkUnavailable()).toBe(false);

    now++;
    await expect(feed.discoverInstruments("okx")).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(health.listActive()).toEqual([]);
  });

  it("coalesces health probes after concurrent upstream errors", async () => {
    let probes = 0;
    const feed = new RemoteHubMarketFeed({
      hubUrl: "http://localhost:8787", authToken: TOKEN,
      fetch: async (url) => {
        if (url.endsWith(HUB_API_PATHS.health)) {
          probes++;
          return { ok: true, status: 200, json: async () => ({ venues: {} }) };
        }
        return { ok: false, status: 451, json: async () => ({}) };
      },
    });
    cleanups.push(() => feed.close());
    const results = await Promise.allSettled([
      feed.fetchHistoricalBars(BINANCE_BTC, "1m"),
      feed.fetchHistoricalBars(BINANCE_BTC, "5m"),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(probes).toBe(1);
  });

  it("isolates single-venue HTTP errors (502 UPSTREAM_ERROR / 451 / 403 / 429) without reporting HUB_CONNECTION_LOST and recovers HTTP link anomalies", async () => {
    let barsMode: "502_upstream" | "451" | "403" | "429" | "500" | "ok" = "502_upstream";
    const stub = createRfc6455StubHub({
      authToken: TOKEN,
      onHttp: (_req, res, url, defaultHandle) => {
        if (url.pathname === HUB_API_PATHS.bars && barsMode !== "ok") {
          res.setHeader("content-type", "application/json");
          if (barsMode === "502_upstream") {
            res.statusCode = 502;
            res.end(JSON.stringify({ error: { code: "UPSTREAM_ERROR", message: "Binance timeout" } }));
            return;
          }
          if (barsMode === "451") {
            res.statusCode = 451;
            res.end(JSON.stringify({ error: { code: "EXCHANGE_GEO_BLOCKED", message: "HTTP 451" } }));
            return;
          }
          if (barsMode === "403") {
            res.statusCode = 403;
            res.end(JSON.stringify({ error: { code: "EXCHANGE_ACCESS_FORBIDDEN", message: "HTTP 403" } }));
            return;
          }
          if (barsMode === "429") {
            res.statusCode = 429;
            res.setHeader("retry-after", "19");
            res.end(JSON.stringify({ error: { code: "RATE_LIMIT_EXCEEDED", message: "HTTP 429" } }));
            return;
          }
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Hub boom" } }));
          return;
        }
        defaultHandle();
      },
    });
    stub.setVenueHealth("okx", {
      venue: "okx",
      status: "unhealthy",
      connected: false,
      activeStreams: 1,
      activeAnomalyCount: 1,
      degradedNotice: "[CRITICAL] EXCHANGE_GEO_BLOCKED: HTTP 451",
    });
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const health = createRecordingHealthReporter();
    const nowTs = Date.now();
    const feed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      now: () => nowTs,
      health: health.reporter,
    });
    cleanups.push(() => feed.close());

    for (const mode of ["502_upstream", "451", "403", "429"] as const) {
      barsMode = mode;
      const request = feed.fetchHistoricalBars(BINANCE_BTC, "1m");
      await expect(request).rejects.toThrow(/Hub HTTP/);
      if (mode === "429") {
        await expect(request).rejects.toMatchObject({
          name: "RateLimitCooldownError", venue: "binance", retryUntilTs: nowTs + 19_000,
        });
      } else if (mode === "403" || mode === "451") {
        await expect(request).rejects.toMatchObject({
          name: "ExchangeAccessBlockedError", venue: "binance", status: Number(mode),
        });
      }
    }
    await waitForCondition(() =>
      health.listActive().some((a) => a.code === "HUB_VENUE_DEGRADED" && a.venue === "okx"),
    );
    expect(health.listActive().some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);
    expect(isInstrumentAlertsPaused(OKX_ID, health.listActive())).toBe(true);
    expect(isInstrumentAlertsPaused(BINANCE_ID, health.listActive())).toBe(false);

    // True Hub 500 reports HUB_CONNECTION_LOST, and subsequent successful HTTP clears it.
    barsMode = "500";
    await expect(feed.fetchHistoricalBars(BINANCE_BTC, "1m")).rejects.toThrow(/Hub HTTP 500/);
    expect(health.listActive().some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(true);

    barsMode = "ok";
    await feed.fetchHistoricalBars(BINANCE_BTC, "1m");
    expect(health.listActive().some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);
  });

  it("detects real undici WSS 401 via health probe, halts reconnect retries, guards stale socket errors, and drops silent sockets via Ping/Pong", async () => {
    const stub = createRfc6455StubHub({ authToken: TOKEN });
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const badHealth = createRecordingHealthReporter();
    const badFeed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: "wrong-token",
      health: badHealth.reporter,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    cleanups.push(() => badFeed.close());

    const authAc = new AbortController();
    cleanups.push(() => authAc.abort());
    const authLoop = (async () => {
      for await (const _ of badFeed.streamBars(BINANCE_BTC, "1m", authAc.signal)) {
        // noop
      }
    })();

    await waitForCondition(() =>
      badHealth.listActive().some((a) => a.code === "HUB_AUTH_FAILED" && a.severity === "critical"),
    );
    const upgradesAfterAuthFail = stub.wsUpgradesAttempted;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(stub.wsUpgradesAttempted).toBe(upgradesAfterAuthFail);
    expect(badHealth.listActive().some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);
    authAc.abort();
    await Promise.allSettled([authLoop]);

    // Stale socket error ignored + silent half-open socket without pong terminates and reconnects.
    const controlledSockets: ControlledSocket[] = [];
    const kaHealth = createRecordingHealthReporter();
    const kaFeed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      health: kaHealth.reporter,
      pingIntervalMs: 40,
      pongTimeoutMs: 60,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      wsFactory: () => {
        const s = new ControlledSocket();
        controlledSockets.push(s);
        queueMicrotask(() => {
          s.open();
          s.emit("message", {
            data: JSON.stringify({ type: "welcome", hubBootId: "b1", headSeq: 0 }),
          });
        });
        return s;
      },
    });
    cleanups.push(() => kaFeed.close());

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const loop = (async () => {
      for await (const _ of kaFeed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        // noop
      }
    })();

    await waitForCondition(() => controlledSockets.length >= 2 && controlledSockets[0]!.terminated);
    const reportsBeforeStale = kaHealth.history.filter(
      (h) => h.action === "report" && h.code === "HUB_CONNECTION_LOST",
    ).length;
    controlledSockets[0]!.emit("error", { message: "stale socket late error" });
    const reportsAfterStale = kaHealth.history.filter(
      (h) => h.action === "report" && h.code === "HUB_CONNECTION_LOST",
    ).length;
    expect(reportsAfterStale).toBe(reportsBeforeStale);
    expect(controlledSockets[0]!.pings).toBeGreaterThanOrEqual(1);

    ac.abort();
    await Promise.allSettled([loop]);
  });

  it("suppresses mid-bar silence STALE when Hub WSS and venue health are healthy, but recovers on missed close or degraded venue", async () => {
    const t0 = 1_700_000_400_000;
    let nowTs = t0 + 1_000;
    const stub = createRfc6455StubHub({ authToken: TOKEN });
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const dataDir = mkdtempSync(path.join(os.tmpdir(), "talaria-rh-wd-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const feed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      now: () => nowTs,
    });
    const df = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      autoBackfillOnEmpty: false,
      barStreamWatchdogIntervalMs: 15,
      barStreamCloseGraceMs: 10_000,
      initialBackoffMs: 20,
      maxBackoffMs: 50,
      now: () => nowTs,
    });
    cleanups.push(async () => {
      await df.close();
      await feed.close();
    });

    const statuses: FeedStreamStatus[] = [];
    df.onFeedStatus((s) => {
      if (s.kind === "bars" && s.instrumentId === BINANCE_ID && s.timeframe === "15m") {
        statuses.push(s);
      }
    });

    const received: MarketTickEvent[] = [];
    const ac = new AbortController();
    const pump = (async () => {
      for await (const t of df.subscribeRealtime(BINANCE_ID, "15m", {
        signal: ac.signal,
        persistTarget: "viewing",
        healPreSubscriptionGap: false,
        healDerivatives: false,
      })) {
        received.push(t);
      }
    })();

    await waitForCondition(() => feed.isBarTransportAlive(BINANCE_BTC, "15m"));
    stub.emitEvent(
      formatBarChannel(BINANCE_ID, "15m"),
      nowTs,
      {
        instrumentId: BINANCE_ID,
        timeframe: "15m",
        tsEvent: t0,
        tsAvailable: nowTs,
        isBarClosed: false,
        bar: { ...makeBar(BINANCE_ID, t0, "95000", false, nowTs), timeframe: "15m" },
      },
    );
    await waitForCondition(() => received.length >= 1);

    // 45s mid-bar silence while Hub WSS and binance venue are healthy -> no STALE, no re-subscribe
    nowTs = t0 + 46_000;
    await new Promise((r) => setTimeout(r, 60));
    expect(statuses.filter((s) => s.mode === "STALE")).toEqual([]);
    expect(stub.receivedFrames.filter((f) => f.type === "subscribe")).toHaveLength(1);

    // Venue degrades -> isBarTransportAlive becomes false -> prolongedSilence fires STALE
    stub.connections[0]!.sendFrame({
      type: "health",
      venues: {
        binance: {
          venue: "binance",
          status: "degraded",
          connected: false,
          activeStreams: 0,
          activeAnomalyCount: 1,
          degradedNotice: "upstream down",
        },
      },
    });
    await waitForCondition(() => !feed.isBarTransportAlive(BINANCE_BTC, "15m"));
    await waitForCondition(() =>
      statuses.some((s) => s.mode === "STALE" && s.message?.includes("prolonged period")),
    );

    // Restore venue health and verify hard Missed bar close still triggers even when transport is alive
    statuses.length = 0;
    stub.connections[0]!.sendFrame({
      type: "health",
      venues: {
        binance: {
          venue: "binance",
          status: "healthy",
          connected: true,
          activeStreams: 1,
          activeAnomalyCount: 0,
          degradedNotice: null,
        },
      },
    });
    await waitForCondition(() => feed.isBarTransportAlive(BINANCE_BTC, "15m"));
    const prevReceived = received.length;
    stub.emitEvent(
      formatBarChannel(BINANCE_ID, "15m"),
      nowTs,
      {
        instrumentId: BINANCE_ID,
        timeframe: "15m",
        tsEvent: t0,
        tsAvailable: nowTs,
        isBarClosed: false,
        bar: { ...makeBar(BINANCE_ID, t0, "95010", false, nowTs), timeframe: "15m" },
      },
    );
    await waitForCondition(() => received.length > prevReceived);
    nowTs = t0 + 910_500;
    await waitForCondition(() =>
      statuses.some((s) => s.mode === "STALE" && s.message?.includes("Missed bar close")),
    );

    ac.abort();
    await Promise.allSettled([pump]);
  });

  it("stamps local tsAvailable while preserving Hub sourceTsAvailable and keeps late revisions of earlier bars", async () => {
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 60_000;
    const hubAvailA1 = t0 + 1_000;
    const hubAvailB1 = t1 + 1_000;
    const hubAvailA2 = t1 + 5_000;
    let localNow = t0 + 10_000;

    const ch = formatBarChannel(BINANCE_ID, "1m");
    const derivCh = formatDerivativeChannel(BINANCE_ID, "funding_rate");
    let releaseBackfill!: () => void;
    let backfillStarted!: () => void;
    const backfillStartedPromise = new Promise<void>((resolve) => {
      backfillStarted = resolve;
    });
    let holdBackfill = false;
    const stub = createRfc6455StubHub({
      authToken: TOKEN,
      onHttp: (req, res, url, defaultHandle) => {
        if (holdBackfill && url.pathname === HUB_API_PATHS.bars) {
          backfillStarted();
          void new Promise<void>((resolve) => {
            releaseBackfill = resolve;
          }).then(() => {
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                instrumentId: BINANCE_ID,
                timeframe: "1m",
                bars: [{ ...makeBar(BINANCE_ID, t1, "95100.0", true, hubAvailB1), revision: 1 }],
                coveredRanges: [],
                degraded: false,
                updatedTs: hubAvailB1,
              }),
            );
          });
          return;
        }
        defaultHandle();
      },
    });
    stub.setHistoricalBars([
      makeBar(BINANCE_ID, t0, "95000.0", true, hubAvailA1),
    ]);
    stub.setHistoricalDerivatives([
      {
        instrumentId: BINANCE_ID,
        kind: "funding_rate",
        tsEvent: t0,
        tsAvailable: hubAvailA1,
        value: assertDecimalStr("0.0001"),
      },
    ]);
    const { baseUrl } = await stub.listen();
    cleanups.push(() => stub.close());

    const feed = new RemoteHubMarketFeed({
      hubUrl: baseUrl,
      authToken: TOKEN,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      now: () => localNow,
    });
    cleanups.push(() => feed.close());

    // HTTP bars & derivatives preserve Hub tsAvailable as sourceTsAvailable and stamp localNow
    const httpBars = await feed.fetchHistoricalBarsWithMeta(BINANCE_BTC, "1m");
    expect(httpBars.bars[0]?.sourceTsAvailable).toBe(hubAvailA1);
    expect(httpBars.bars[0]?.tsAvailable).toBe(localNow);

    const httpDerivs = await feed.fetchHistoricalDerivatives(BINANCE_BTC, ["funding_rate"]);
    expect(httpDerivs[0]?.sourceTsAvailable).toBe(hubAvailA1);
    expect(httpDerivs[0]?.tsAvailable).toBe(localNow);

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const receivedBars: MarketTickEvent[] = [];
    const receivedDerivs: DerivativeRecord[] = [];
    const barPump = (async () => {
      for await (const tick of feed.streamBars(BINANCE_BTC, "1m", ac.signal)) {
        receivedBars.push(tick);
      }
    })();
    const derivPump = (async () => {
      for await (const rec of feed.streamDerivatives(BINANCE_BTC, ["funding_rate"], ac.signal)) {
        receivedDerivs.push(rec);
      }
    })();

    await waitForCondition(() => feed.isConnected && stub.connections.length === 1);
    await waitForCondition(() => stub.connections[0]!.subscriptions.size === 2);

    // 1. Live bar A (rev 1) arrives at localNow = t0 + 10_000
    stub.emitEvent(ch, hubAvailA1, makeTick(BINANCE_ID, t0, "95000.0", true, hubAvailA1));
    stub.emitEvent(derivCh, hubAvailA1, {
      instrumentId: BINANCE_ID,
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: hubAvailA1,
      value: assertDecimalStr("0.0001"),
    });
    await waitForCondition(() => receivedBars.length === 1 && receivedDerivs.length === 1);
    expect(receivedBars[0]!.tsAvailable).toBe(t0 + 10_000);
    expect(receivedBars[0]!.bar.tsAvailable).toBe(t0 + 10_000);
    expect(receivedBars[0]!.bar.sourceTsAvailable).toBe(hubAvailA1);
    expect(receivedDerivs[0]!.tsAvailable).toBe(t0 + 10_000);
    expect(receivedDerivs[0]!.sourceTsAvailable).toBe(hubAvailA1);

    // 2. Live bar B (newer tsEvent) arrives at localNow = t1 + 10_000
    localNow = t1 + 10_000;
    stub.emitEvent(ch, hubAvailB1, makeTick(BINANCE_ID, t1, "95100.0", true, hubAvailB1));
    await waitForCondition(() => receivedBars.length === 2);

    // 3. Reconnect with seq_evicted backfill while WS recovery buffer delivers:
    //    - exact duplicate of A rev 1 (must be deduplicated even though localNow is later!)
    //    - late revision A rev 2 with higher sourceTsAvailable (must NOT be dropped by B's cursor!)
    localNow = t1 + 20_000;
    holdBackfill = true;
    const firstConn = stub.connections[0]!;
    stub.setEvictedThroughSeq(10);
    firstConn.destroy();

    await backfillStartedPromise;
    await waitForCondition(
      () => stub.connections.length === 1 && stub.connections[0] !== firstConn,
    );
    await waitForCondition(() => stub.connections[0]!.subscriptions.has(ch));

    stub.emitEvent(ch, hubAvailA1, {
      ...makeTick(BINANCE_ID, t0, "95000.0", true, hubAvailA1),
      bar: { ...makeBar(BINANCE_ID, t0, "95000.0", true, hubAvailA1), revision: 1 },
    });
    stub.emitEvent(ch, hubAvailA2, {
      ...makeTick(BINANCE_ID, t0, "95005.0", true, hubAvailA2),
      bar: { ...makeBar(BINANCE_ID, t0, "95005.0", true, hubAvailA2), revision: 2 },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseBackfill();
    stub.connections[0]!.destroy();

    await waitForCondition(() => receivedBars.length === 3);
    expect(
      receivedBars.map((tick) => [
        tick.tsEvent,
        tick.bar.close,
        tick.bar.revision ?? 1,
        tick.bar.sourceTsAvailable,
        tick.bar.tsAvailable,
      ]),
    ).toEqual([
      [t0, "95000.0", 1, hubAvailA1, t0 + 10_000],
      [t1, "95100.0", 1, hubAvailB1, t1 + 10_000],
      [t0, "95005.0", 2, hubAvailA2, t1 + 20_000],
    ]);

    ac.abort();
    await Promise.allSettled([barPump, derivPump]);
  });
});
