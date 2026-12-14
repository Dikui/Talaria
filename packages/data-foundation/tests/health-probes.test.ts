import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  buildAnomalyFingerprint,
  NOOP_HEALTH_READER,
  type AnomalyListFilter,
  type AnomalyReportInput,
  type AnomalyResolveInput,
  type BarRecord,
  type ComponentHealthCheckInput,
  type DerivativeRecord,
  type HealthReader,
  type HealthReporter,
  type Instrument,
  type InstrumentHealthStatus,
  type LiquidationRecord,
  type OrderBookSummaryRecord,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
  type Timeframe,
} from "@talaria/types";
import {
  BINANCE_EXCHANGE_MARKETS,
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  FileInstrumentCatalog,
  MultiVenueMarketFeed,
  TalariaDataFoundation,
  extractOrderBookSummary,
  type BinanceFetchLike,
  type CcxtWsLike,
  type HistoricalQueryOptions,
  type MarketFeed,
  type OkxFetchLike,
  type WebSocketLike,
} from "../src/index.js";
import { runPeriodicDerivPoller } from "../src/feed-microstructure-helpers.js";
import { RateLimitCooldownError } from "../src/health-probes.js";

class SpyHealthReporter implements HealthReporter {
  readonly reports: AnomalyReportInput[] = [];
  readonly resolves: AnomalyResolveInput[] = [];
  readonly checks: ComponentHealthCheckInput[] = [];

  reportAnomaly(input: AnomalyReportInput): void {
    this.reports.push(input);
  }

  resolveAnomaly(input: AnomalyResolveInput): void {
    this.resolves.push(input);
  }

  recordComponentCheck(check: ComponentHealthCheckInput): void {
    this.checks.push(check);
  }
}

class StatefulSpyHealth implements HealthReporter, HealthReader {
  readonly reports: AnomalyReportInput[] = [];
  readonly resolves: AnomalyResolveInput[] = [];
  readonly checks: ComponentHealthCheckInput[] = [];
  readonly activeByFingerprint = new Map<string, SystemAnomalyRecord>();
  private seq = 0;

  seedActive(input: AnomalyReportInput & { readonly ts?: number }): SystemAnomalyRecord {
    const ts = input.ts ?? 1_700_000_000_000;
    const fingerprint =
      input.fingerprint ??
      buildAnomalyFingerprint({
        code: input.code,
        venue: input.venue,
        instrumentId: input.instrumentId,
        streamKey: input.streamKey,
        pluginId: input.pluginId,
      });
    this.seq += 1;
    const record: SystemAnomalyRecord = {
      anomalyId: `anom-seed-${this.seq}`,
      fingerprint,
      code: input.code,
      category: input.category,
      severity: input.severity,
      status: "active",
      sourceLayer: input.sourceLayer,
      message: input.message,
      ...(input.venue !== undefined ? { venue: input.venue } : {}),
      ...(input.instrumentId !== undefined ? { instrumentId: input.instrumentId } : {}),
      ...(input.streamKey !== undefined ? { streamKey: input.streamKey } : {}),
      ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
      occurrenceCount: 1,
      firstSeenTs: ts,
      lastSeenTs: ts,
      ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
    };
    this.activeByFingerprint.set(fingerprint, record);
    return record;
  }

  reportAnomaly(input: AnomalyReportInput): void {
    this.reports.push(input);
    this.seedActive(input);
  }

  resolveAnomaly(input: AnomalyResolveInput): void {
    this.resolves.push(input);
    const exactFp =
      input.fingerprint ??
      (input.code !== undefined
        ? buildAnomalyFingerprint({
            code: input.code,
            venue: input.venue,
            instrumentId: input.instrumentId,
            streamKey: input.streamKey,
            pluginId: input.pluginId,
          })
        : undefined);
    if (exactFp !== undefined && this.activeByFingerprint.delete(exactFp)) {
      return;
    }
    for (const [fp, rec] of this.activeByFingerprint) {
      if (input.code !== undefined && rec.code !== input.code) continue;
      if (input.venue !== undefined && rec.venue !== input.venue) continue;
      if (input.instrumentId !== undefined && rec.instrumentId !== input.instrumentId) continue;
      if (input.streamKey !== undefined && rec.streamKey !== input.streamKey) continue;
      if (input.pluginId !== undefined && rec.pluginId !== input.pluginId) continue;
      this.activeByFingerprint.delete(fp);
    }
  }

  recordComponentCheck(check: ComponentHealthCheckInput): void {
    this.checks.push(check);
  }

  getSummary(): SystemHealthSummary {
    return NOOP_HEALTH_READER.getSummary();
  }

  listAnomalies(filter?: AnomalyListFilter): readonly SystemAnomalyRecord[] {
    if (filter?.status === "resolved") {
      return [];
    }
    return Array.from(this.activeByFingerprint.values()).filter((rec) => {
      if (filter?.code !== undefined && rec.code !== filter.code) return false;
      if (filter?.sourceLayer !== undefined && rec.sourceLayer !== filter.sourceLayer) return false;
      if (filter?.venue !== undefined && rec.venue !== filter.venue) return false;
      if (filter?.instrumentId !== undefined && rec.instrumentId !== filter.instrumentId) return false;
      if (filter?.category !== undefined && rec.category !== filter.category) return false;
      return true;
    });
  }

  getInstrumentHealth(instrumentId: string): InstrumentHealthStatus {
    return NOOP_HEALTH_READER.getInstrumentHealth(instrumentId);
  }

  subscribe(): () => void {
    return () => {};
  }
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-probes-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(
  instrumentId: string,
  timeframe: Timeframe,
  tsEvent: number,
  tsAvailable: number,
  close = "50000",
): BarRecord {
  return {
    instrumentId,
    timeframe,
    tsEvent,
    tsAvailable,
    open: assertDecimalStr(close),
    high: assertDecimalStr(close),
    low: assertDecimalStr(close),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  };
}

function makeResponse(params: {
  readonly ok: boolean;
  readonly status: number;
  readonly jsonBody?: unknown;
  readonly textBody?: string;
  readonly headers?: Record<string, string>;
  readonly buffer?: ArrayBuffer;
}): {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null; entries(): IterableIterator<[string, string]> };
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
} {
  const hdrs = new Map<string, string>();
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    hdrs.set(k.toLowerCase(), v);
  }
  return {
    ok: params.ok,
    status: params.status,
    headers: {
      get(name: string) {
        return hdrs.get(name.toLowerCase()) ?? null;
      },
      entries() {
        return hdrs.entries();
      },
    },
    async json() {
      return params.jsonBody ?? {};
    },
    async arrayBuffer() {
      return params.buffer ?? new ArrayBuffer(0);
    },
    async text() {
      return params.textBody ?? JSON.stringify(params.jsonBody ?? {});
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Ticket 02 — Data Foundation health probes", () => {
  it("supports MultiVenueMarketFeed health forwarding to Binance and OKX feeds", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcBinance = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const btcOkx = catalog.get("OKX:BTC-USDT-PERP")!;
    const spy = new SpyHealthReporter();
    const clock = 1_700_000_000_000;

    const okxFetch: OkxFetchLike = async () =>
      makeResponse({
        ok: true,
        status: 200,
        jsonBody: { code: "50011", msg: "Too Many Requests" },
      });
    const binanceFetch: BinanceFetchLike = async () =>
      makeResponse({
        ok: false,
        status: 418,
        jsonBody: { msg: `IP banned until ${clock + 60_000}.` },
      });

    const router = new MultiVenueMarketFeed({
      health: spy,
      now: () => clock,
      okxOptions: { fetchFn: okxFetch },
      binanceOptions: { fetchFn: binanceFetch },
    });

    await expect(router.fetchHistoricalBars(btcBinance, "1m", { limit: 1 })).rejects.toThrow(/418/);
    await expect(router.fetchHistoricalBars(btcOkx, "1m", { limit: 1 })).rejects.toThrow(/50011/);

    expect(
      spy.reports.some((r) => r.code === "RATE_LIMIT_IP_BANNED" && r.venue === "binance"),
    ).toBe(true);
    expect(
      spy.reports.some((r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx"),
    ).toBe(true);
    await router.close();
  });

  it("mirrors FeedStreamStatus transitions, suppresses routine <10s reconnects via transient=true, and detects reconnect storms", () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      health: spy,
      now: () => clock,
      feedMode: "LIVE",
    });

    const update = (foundation as unknown as {
      updateFeedStatus(key: string, patch: Record<string, unknown>): void;
    }).updateFeedStatus.bind(foundation);

    const streamKey = "BINANCE:BTC-USDT-PERP:1m";
    const instrumentId = "BINANCE:BTC-USDT-PERP";

    // Routine 24h reconnect recovering within 4 seconds -> transient: true + resolved
    update(streamKey, {
      instrumentId,
      timeframe: "1m",
      kind: "bars",
      mode: "LIVE",
      reconnectAttempt: 0,
      gapCount: 0,
    });
    clock += 1_000;
    update(streamKey, {
      instrumentId,
      timeframe: "1m",
      kind: "bars",
      mode: "RECONNECTING",
      reconnectAttempt: 1,
      gapCount: 0,
      message: "24h WS reconnect",
    });
    clock += 4_000;
    update(streamKey, {
      instrumentId,
      timeframe: "1m",
      kind: "bars",
      mode: "LIVE",
      reconnectAttempt: 0,
      gapCount: 0,
    });

    expect(
      spy.reports.some(
        (r) =>
          r.code === "NET_WS_RECONNECT" &&
          r.transient === true &&
          r.suppressTransientMs === 10_000 &&
          r.venue === "binance",
      ),
    ).toBe(true);
    expect(spy.reports.some((r) => r.code === "NET_WS_RECONNECT_STORM")).toBe(false);
    expect(
      spy.resolves.some((r) => r.code === "NET_WS_RECONNECT" && r.streamKey === streamKey),
    ).toBe(true);

    // STALE -> STREAM_STALE error, then LIVE -> resolved
    clock += 5_000;
    update(streamKey, {
      instrumentId,
      timeframe: "1m",
      kind: "bars",
      mode: "STALE",
      reconnectAttempt: 0,
      gapCount: 0,
      message: "Missed bar close",
    });
    expect(
      spy.reports.some(
        (r) =>
          r.code === "STREAM_STALE" &&
          r.severity === "error" &&
          r.transient === true &&
          r.suppressTransientMs === 10_000 &&
          r.category === "data_freshness" &&
          r.instrumentId === instrumentId,
      ),
    ).toBe(true);
    expect(
      spy.checks.some((c) => c.componentId === `stream:${streamKey}` && c.status === "fail"),
    ).toBe(true);

    clock += 2_000;
    update(streamKey, {
      instrumentId,
      timeframe: "1m",
      kind: "bars",
      mode: "LIVE",
      reconnectAttempt: 0,
      gapCount: 0,
    });
    expect(
      spy.resolves.some((r) => r.code === "STREAM_STALE" && r.streamKey === streamKey),
    ).toBe(true);

    // >= 5 reconnects in 5m -> NET_WS_RECONNECT_STORM (transient: false)
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      clock += 10_000;
      update(streamKey, {
        instrumentId,
        timeframe: "1m",
        kind: "bars",
        mode: "RECONNECTING",
        reconnectAttempt: attempt,
        gapCount: 0,
        message: `WS disconnect #${attempt}`,
      });
    }

    const storm = spy.reports.find((r) => r.code === "NET_WS_RECONNECT_STORM");
    expect(storm).toBeDefined();
    expect(storm?.severity).toBe("error");
    expect(storm?.transient).toBe(false);
    expect(storm?.category).toBe("network");
    expect(storm?.venue).toBe("binance");

    return foundation.close();
  });

  it("handles Binance FAPI and Spot 429/418 backoff, X-MBX-USED-WEIGHT-* >=80% warn, and recovery", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const btcSpot =
      catalog.get("BINANCE:BTC-USDT-SPOT") ??
      BINANCE_EXCHANGE_MARKETS.find((m) => m.instrumentId === "BINANCE:BTC-USDT-SPOT")!;
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;

    let fapiMode: "weight_high" | "429" | "418" | "clean" = "weight_high";
    let spotMode: "weight_high" | "429" | "418" | "clean" = "weight_high";

    const mockFetch: BinanceFetchLike = async (url) => {
      const klineRow = [
        clock - 60_000,
        "50000",
        "50100",
        "49900",
        "50050",
        "5",
        clock - 1,
        "250000",
        10,
        "3",
        "150000",
        "0",
      ];
      if (url.startsWith("https://fapi.binance.com")) {
        if (fapiMode === "weight_high") {
          return makeResponse({
            ok: true,
            status: 200,
            headers: { "X-MBX-USED-WEIGHT-1M": "1920" }, // 80% of 2400
            jsonBody: [klineRow],
          });
        }
        if (fapiMode === "429") {
          return makeResponse({
            ok: false,
            status: 429,
            headers: { "Retry-After": "10", "X-MBX-USED-WEIGHT-1M": "2450" },
            textBody: "Too many requests",
          });
        }
        if (fapiMode === "418") {
          return makeResponse({
            ok: false,
            status: 418,
            jsonBody: { msg: `IP banned until ${clock + 30_000}.` },
          });
        }
        return makeResponse({
          ok: true,
          status: 200,
          headers: { "X-MBX-USED-WEIGHT-1M": "500" },
          jsonBody: [klineRow],
        });
      }
      if (url.startsWith("https://api.binance.com") || url.startsWith("https://data-api.binance.vision")) {
        if (spotMode === "weight_high") {
          return makeResponse({
            ok: true,
            status: 200,
            headers: { "X-MBX-USED-WEIGHT-1M": "4800" }, // 80% of 6000
            jsonBody: [klineRow],
          });
        }
        if (spotMode === "429") {
          return makeResponse({
            ok: false,
            status: 429,
            headers: { "Retry-After": "10" },
            textBody: "Spot rate limit",
          });
        }
        if (spotMode === "418") {
          return makeResponse({
            ok: false,
            status: 418,
            jsonBody: { msg: `IP banned until ${clock + 30_000}.` },
          });
        }
        return makeResponse({
          ok: true,
          status: 200,
          headers: { "X-MBX-USED-WEIGHT-1M": "200" },
          jsonBody: [klineRow],
        });
      }
      return makeResponse({ ok: false, status: 404 });
    };

    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: mockFetch,
      now: () => clock,
      health: spy,
    });

    // 1) Weight approaching on FAPI & Spot
    await feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    await feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 });
    expect(
      spy.reports.filter((r) => r.code === "RATE_LIMIT_APPROACHING" && r.severity === "warn"),
    ).toHaveLength(2);

    // 2) Spot 429 must NOT block FAPI, and enforces Spot backoff
    spotMode = "429";
    await expect(feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 })).rejects.toThrow(/429/);
    expect(
      spy.reports.some(
        (r) =>
          r.code === "RATE_LIMIT_EXCEEDED" &&
          r.severity === "error" &&
          r.streamKey === "binance:spot",
      ),
    ).toBe(true);
    // Spot is in backoff window now
    await expect(feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 })).rejects.toThrow(
      /Spot(?: Vision)? rate-limited/,
    );
    expect(await feed.fetchOrderBookSummary(btcSpot)).toBeNull();
    // FAPI still succeeds cleanly and resolves FAPI weight warning
    fapiMode = "clean";
    await feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_APPROACHING" && r.streamKey === "binance:fapi",
      ),
    ).toBe(true);

    // 3) Advance past Spot backoff -> Spot clean response resolves Spot 429 & weight warning
    clock += 15_000;
    spotMode = "clean";
    await feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 });
    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_EXCEEDED" && r.streamKey === "binance:spot",
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_APPROACHING" && r.streamKey === "binance:spot",
      ),
    ).toBe(true);

    // 4) Spot 418 IP ban -> critical RATE_LIMIT_IP_BANNED + backoff, resolved after unban
    spotMode = "418";
    await expect(feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 })).rejects.toThrow(/418/);
    expect(
      spy.reports.some(
        (r) =>
          r.code === "RATE_LIMIT_IP_BANNED" &&
          r.severity === "critical" &&
          r.streamKey === "binance:spot",
      ),
    ).toBe(true);
    await expect(feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 })).rejects.toThrow(
      /Spot(?: Vision)? rate-limited/,
    );

    clock += 35_000;
    spotMode = "clean";
    await feed.fetchHistoricalBars(btcSpot, "1m", { limit: 1 });
    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_IP_BANNED" && r.streamKey === "binance:spot",
      ),
    ).toBe(true);

    // 5) FAPI 429 & 418
    fapiMode = "429";
    await expect(feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 })).rejects.toThrow(/429/);
    expect(
      spy.reports.some(
        (r) => r.code === "RATE_LIMIT_EXCEEDED" && r.streamKey === "binance:fapi",
      ),
    ).toBe(true);
    clock += 15_000;
    fapiMode = "418";
    await expect(feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 })).rejects.toThrow(/418/);
    expect(
      spy.reports.some(
        (r) =>
          r.code === "RATE_LIMIT_IP_BANNED" &&
          r.severity === "critical" &&
          r.streamKey === "binance:fapi",
      ),
    ).toBe(true);
    clock += 35_000;
    fapiMode = "clean";
    await feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_IP_BANNED" && r.streamKey === "binance:fapi",
      ),
    ).toBe(true);

    await feed.close();
  });

  it("detects OKX 50011, repeated 50001, HTTP 429 backoff/recovery, and archive fetch failures", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxPerp = catalog.get("OKX:BTC-USDT-PERP")!;
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;
    let mode: "50011" | "50001" | "429" | "archive_fail" | "clean" = "50011";

    const okxFetch: OkxFetchLike = async (url) => {
      if (url.includes("/api/v5/public/market-data-history")) {
        if (mode === "archive_fail") {
          return makeResponse({ ok: false, status: 503 });
        }
        return makeResponse({ ok: true, status: 200, jsonBody: { code: "0", data: [] } });
      }
      if (mode === "50011") {
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: { code: "50011", msg: "Too Many Requests" },
        });
      }
      if (mode === "50001") {
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: { code: "50001", msg: "Service temporarily unavailable" },
        });
      }
      if (mode === "429") {
        return makeResponse({
          ok: false,
          status: 429,
          headers: { "Retry-After": "10" },
        });
      }
      return makeResponse({
        ok: true,
        status: 200,
        jsonBody: {
          code: "0",
          data: [[String(clock - 60_000), "50000", "50100", "49900", "50050", "1", "0.01", "500", "1"]],
        },
      });
    };

    const feed = new CcxtOkxFeed({
      fetchFn: okxFetch,
      now: () => clock,
      health: spy,
      okxRateLimitBackoffMs: 5_000,
      okxOverloadThreshold: 2,
    });

    // 1) OKX 50011 -> backoff + RATE_LIMIT_EXCEEDED
    await expect(feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(/50011/);
    expect(
      spy.reports.some(
        (r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx" && r.streamKey === "okx:rest",
      ),
    ).toBe(true);
    await expect(feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(
      /OKX rate-limited/,
    );

    clock += 6_000;
    mode = "clean";
    await feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    expect(
      spy.resolves.some((r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx"),
    ).toBe(true);

    // 2) Repeated OKX 50001 -> 1st warn only, 2nd triggers backoff + RATE_LIMIT_EXCEEDED
    spy.reports.length = 0;
    spy.resolves.length = 0;
    mode = "50001";
    await expect(feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(/50001/);
    expect(spy.reports.some((r) => r.code === "RATE_LIMIT_EXCEEDED")).toBe(false);
    await expect(feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(/50001/);
    expect(
      spy.reports.some((r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx"),
    ).toBe(true);
    await expect(feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(
      /OKX rate-limited/,
    );

    clock += 6_000;
    mode = "clean";
    await feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    expect(
      spy.resolves.some((r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx"),
    ).toBe(true);

    // 3) OKX HTTP 429
    spy.reports.length = 0;
    spy.resolves.length = 0;
    mode = "429";
    await expect(feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(/429/);
    expect(
      spy.reports.some((r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx"),
    ).toBe(true);
    clock += 12_000;
    mode = "clean";
    await feed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    expect(
      spy.resolves.some((r) => r.code === "RATE_LIMIT_EXCEEDED" && r.venue === "okx"),
    ).toBe(true);

    // 4) Archive fetch failure -> degraded=true (never silent)
    mode = "archive_fail";
    const archiveFailRes = await feed.fetchHistoricalBarsWithMeta(okxPerp, "1m", {
      sinceTs: clock - 45 * 86_400_000,
      untilTs: clock,
    });
    expect(archiveFailRes.degraded).toBe(true);

    await feed.close();
  });

  it("detects silent stalls on derivatives and orderbook_summary streams while never false-staling quiet liquidations", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();

    let derivAttempt = 0;
    let obAttempt = 0;
    let liqAttempt = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async *streamDerivatives(instrument, _kinds, signal) {
        derivAttempt += 1;
        if (derivAttempt === 1) {
          // Hang silently until aborted by watchdog
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        const nowTs = Date.now();
        yield {
          instrumentId: instrument.instrumentId,
          kind: "mark_price",
          tsEvent: nowTs,
          tsAvailable: nowTs,
          value: assertDecimalStr("50000"),
        } satisfies DerivativeRecord;
      },
      async *streamOrderBookSummaries(instrument, signal) {
        obAttempt += 1;
        if (obAttempt === 1) {
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }
        const nowTs = Date.now();
        const ob = extractOrderBookSummary({
          instrument,
          bids: [["49999", "10"]],
          asks: [["50001", "10"]],
          tsEvent: nowTs,
          tsAvailable: nowTs,
          convertContractSize: false,
        });
        if (ob) {
          yield ob;
        }
      },
      async *streamLiquidations(instrument, signal) {
        liqAttempt += 1;
        // Wait quietly past deriv/ob stale thresholds with zero events, then yield or error
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 140);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (liqAttempt === 1) {
          // Unexpected WS error after quiet period -> reconnects via catch
          throw new Error("forceOrder WS unexpected close");
        }
        const nowTs = Date.now();
        yield {
          instrumentId: instrument.instrumentId,
          tsEvent: nowTs,
          tsAvailable: nowTs,
          side: "long",
          price: assertDecimalStr("49900"),
          qty: assertDecimalStr("2"),
          notional: assertDecimalStr("99800"),
          source: "ws",
        } satisfies LiquidationRecord;
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      health: spy,
      initialBackoffMs: 10,
      maxBackoffMs: 20,
      derivStaleTimeoutMs: 60,
      orderBookStaleTimeoutMs: 60,
      auxStreamWatchdogIntervalMs: 15,
    });

    const ac = new AbortController();
    const derivOut: DerivativeRecord[] = [];
    for await (const d of foundation.subscribeDerivatives(
      "BINANCE:BTC-USDT-PERP",
      ["mark_price"],
      ac.signal,
    )) {
      derivOut.push(d);
      break;
    }
    expect(derivAttempt).toBe(2);
    expect(derivOut).toHaveLength(1);
    expect(
      spy.reports.some(
        (r) => r.code === "STREAM_STALE" && r.streamKey === "deriv:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) => r.code === "STREAM_STALE" && r.streamKey === "deriv:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);

    const obOut: OrderBookSummaryRecord[] = [];
    for await (const ob of foundation.subscribeOrderBookSummaries(
      "BINANCE:BTC-USDT-PERP",
      ac.signal,
    )) {
      obOut.push(ob);
      break;
    }
    expect(obAttempt).toBe(2);
    expect(obOut).toHaveLength(1);
    expect(
      spy.reports.some(
        (r) => r.code === "STREAM_STALE" && r.streamKey === "ob:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);

    // Liquidations quiet for > 2x stale timeout -> NEVER emits STREAM_STALE
    const liqOut: LiquidationRecord[] = [];
    for await (const liq of foundation.subscribeLiquidations(
      "BINANCE:BTC-USDT-PERP",
      ac.signal,
    )) {
      liqOut.push(liq);
      break;
    }
    expect(liqAttempt).toBe(2);
    expect(liqOut).toHaveLength(1);
    expect(
      spy.reports.some(
        (r) => r.code === "STREAM_STALE" && r.streamKey === "liq:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(false);
    expect(
      spy.reports.some(
        (r) => r.code === "NET_WS_RECONNECT" && r.streamKey === "liq:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);

    ac.abort();
    await foundation.close();
  });

  it("reports STORAGE_FLUSH_FAILED and STORAGE_HOT_BACKLOG with recovery", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    const clock = t0 + 180_000;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      health: spy,
      now: () => clock,
      flushThreshold: 0, // disable auto-flush so backlog can build
      hotBacklogThreshold: 2,
    });

    // 1) Hot backlog exceeds threshold (2 bars in hotStore) -> STORAGE_HOT_BACKLOG error
    await foundation.ingestBar(makeBar("BINANCE:BTC-USDT-PERP", "1m", t0, clock));
    await foundation.ingestBar(makeBar("BINANCE:BTC-USDT-PERP", "1m", t0 + 60_000, clock));
    expect(
      spy.reports.some(
        (r) => r.code === "STORAGE_HOT_BACKLOG" && r.severity === "error" && r.category === "storage",
      ),
    ).toBe(true);

    // 2) flushColdStore failure -> STORAGE_FLUSH_FAILED error
    const coldStore = (foundation as unknown as {
      coldStore: { exportBarsPartition: (...args: unknown[]) => Promise<unknown> };
    }).coldStore;
    const origExport = coldStore.exportBarsPartition.bind(coldStore);
    let failFlush = true;
    coldStore.exportBarsPartition = async (...args: unknown[]) => {
      if (failFlush) {
        throw new Error("Simulated parquet disk full");
      }
      return origExport(...args);
    };

    await expect(foundation.flushColdStore()).rejects.toThrow(/Simulated parquet disk full/);
    expect(
      spy.reports.some(
        (r) => r.code === "STORAGE_FLUSH_FAILED" && r.severity === "error" && r.category === "storage",
      ),
    ).toBe(true);

    // 3) Subsequent flush succeeds -> resolves both STORAGE_FLUSH_FAILED and STORAGE_HOT_BACKLOG
    failFlush = false;
    await foundation.flushColdStore();
    expect(spy.resolves.some((r) => r.code === "STORAGE_FLUSH_FAILED")).toBe(true);
    expect(spy.resolves.some((r) => r.code === "STORAGE_HOT_BACKLOG")).toBe(true);

    await foundation.close();
  });

  it("resolves both RATE_LIMIT_EXCEEDED and RATE_LIMIT_IP_BANNED when Binance transitions 429 -> 418 -> 200", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;
    let mode: "429" | "418" | "clean" = "429";

    const mockFetch: BinanceFetchLike = async () => {
      if (mode === "429") {
        return makeResponse({
          ok: false,
          status: 429,
          headers: { "Retry-After": "5" },
          textBody: "Rate limit",
        });
      }
      if (mode === "418") {
        return makeResponse({
          ok: false,
          status: 418,
          jsonBody: { msg: `IP banned until ${clock + 10_000}.` },
        });
      }
      return makeResponse({
        ok: true,
        status: 200,
        jsonBody: [
          [
            clock - 60_000,
            "50000",
            "50100",
            "49900",
            "50050",
            "5",
            clock - 1,
            "250000",
            10,
            "3",
            "150000",
            "0",
          ],
        ],
      });
    };

    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: mockFetch,
      now: () => clock,
      health: spy,
    });

    await expect(feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 })).rejects.toThrow(/429/);
    clock += 6_000;
    mode = "418";
    await expect(feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 })).rejects.toThrow(/418/);

    clock += 12_000;
    mode = "clean";
    await feed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });

    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_EXCEEDED" && r.streamKey === "binance:fapi",
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) => r.code === "RATE_LIMIT_IP_BANNED" && r.streamKey === "binance:fapi",
      ),
    ).toBe(true);

    await feed.close();
  });

  it("preserves disconnect error message on NET_WS_RECONNECT and recovers sparse liq stream to LIVE on WS open without liquidation events", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    let clock = 1_760_000_000_000;

    type ListenerMap = Map<string, Set<(event: unknown) => void>>;
    const sockets: Array<{ listeners: ListenerMap }> = [];

    const feed = new CcxtBinanceUsdmFeed({
      now: () => clock,
      forceOrderWsFactory: () => {
        const listeners: ListenerMap = new Map();
        const sock = {
          listeners,
          addEventListener(type: "open" | "message" | "error" | "close", fn: (event: unknown) => void) {
            let set = listeners.get(type);
            if (!set) {
              set = new Set();
              listeners.set(type, set);
            }
            set.add(fn);
          },
          removeEventListener(type: "open" | "message" | "error" | "close", fn: (event: unknown) => void) {
            listeners.get(type)?.delete(fn);
          },
          close() {},
        };
        sockets.push(sock);
        return sock;
      },
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      health: spy,
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      now: () => clock,
    });

    const statuses: Array<{ mode: string; message?: string }> = [];
    foundation.onFeedStatus((s) => {
      if (s.streamKey === "liq:BINANCE:BTC-USDT-PERP") {
        statuses.push({ mode: s.mode, message: s.message });
      }
    });

    const ac = new AbortController();
    const received: LiquidationRecord[] = [];
    const iterPromise = (async () => {
      for await (const rec of foundation.subscribeLiquidations("BINANCE:BTC-USDT-PERP", ac.signal)) {
        received.push(rec);
      }
    })();

    // Wait for initial WS connection
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    for (const fn of sockets[0]!.listeners.get("open") ?? []) fn({});

    // Simulate unexpected WS disconnect with close code 1006
    clock += 1_000;
    for (const fn of sockets[0]!.listeners.get("close") ?? []) fn({ code: 1006 });

    // Wait for reconnect socket creation
    await vi.waitFor(() => expect(sockets.length).toBe(2));

    // Verify NET_WS_RECONNECT preserves the actual disconnect error message
    const reconnectAnomaly = spy.reports.find(
      (r) => r.code === "NET_WS_RECONNECT" && r.streamKey === "liq:BINANCE:BTC-USDT-PERP",
    );
    expect(reconnectAnomaly).toBeDefined();
    expect(reconnectAnomaly?.message).toBe(
      "Binance forceOrder WebSocket closed unexpectedly (code 1006)",
    );
    expect(statuses.some((s) => s.mode === "RECONNECTING" && s.message?.includes("code 1006"))).toBe(
      true,
    );
    expect(
      statuses.some((s) => s.mode === "RECONNECTING" && s.message === undefined),
    ).toBe(false);

    // Fire WS "open" on socket 2 with ZERO liquidation messages arriving
    clock += 2_000;
    for (const fn of sockets[1]!.listeners.get("open") ?? []) fn({});

    await vi.waitFor(() => {
      expect(
        spy.resolves.some(
          (r) => r.code === "NET_WS_RECONNECT" && r.streamKey === "liq:BINANCE:BTC-USDT-PERP",
        ),
      ).toBe(true);
    });
    expect(received).toHaveLength(0);
    expect(statuses.at(-1)?.mode).toBe("LIVE");
    expect(
      spy.checks.at(-1)?.componentId,
    ).toBe("stream:liq:BINANCE:BTC-USDT-PERP");
    expect(spy.checks.at(-1)?.status).toBe("pass");

    ac.abort();
    await iterPromise;
    await foundation.close();
  });

  it("does not resolve RATE_LIMIT_IP_BANNED or RATE_LIMIT_EXCEEDED early on in-flight 200 responses before retryUntilTs", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const okxPerp = catalog.get("OKX:BTC-USDT-PERP")!;
    const spy = new StatefulSpyHealth();
    let clock = 1_700_000_000_000;

    let releaseBinanceInFlight!: () => void;
    const binanceInFlightGate = new Promise<void>((resolve) => {
      releaseBinanceInFlight = resolve;
    });
    let binanceCall = 0;
    const binanceFetch: BinanceFetchLike = async () => {
      binanceCall += 1;
      const callIdx = binanceCall;
      if (callIdx === 1) {
        await binanceInFlightGate;
        return makeResponse({ ok: true, status: 200, jsonBody: [] });
      }
      if (callIdx === 2) {
        return makeResponse({
          ok: false,
          status: 418,
          jsonBody: {
            code: -1003,
            msg: `Way too many requests; IP(198.51.100.1) banned until ${clock + 60_000}.`,
          },
        });
      }
      return makeResponse({
        ok: true,
        status: 200,
        jsonBody: [
          [
            clock - 60_000,
            "50000",
            "50100",
            "49900",
            "50050",
            "5",
            clock - 1,
            "250000",
            10,
            "3",
            "150000",
            "0",
          ],
        ],
      });
    };

    const binanceFeed = new CcxtBinanceUsdmFeed({
      fetchFn: binanceFetch,
      now: () => clock,
      health: spy,
    });

    const p1 = binanceFeed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    await expect(binanceFeed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 })).rejects.toThrow(/418/);
    expect(spy.listAnomalies({ code: "RATE_LIMIT_IP_BANNED", status: "active" })).toHaveLength(1);

    // 170ms later the older in-flight request resolves 200 -> must NOT clear RATE_LIMIT_IP_BANNED
    clock += 170;
    releaseBinanceInFlight();
    await p1;
    expect(spy.listAnomalies({ code: "RATE_LIMIT_IP_BANNED", status: "active" })).toHaveLength(1);
    expect(
      spy.checks.some((c) => c.componentId === "feed:binance:fapi" && c.status === "pass"),
    ).toBe(false);

    // After ban expires, clean response resolves RATE_LIMIT_IP_BANNED
    clock += 61_000;
    await binanceFeed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    expect(spy.listAnomalies({ code: "RATE_LIMIT_IP_BANNED", status: "active" })).toHaveLength(0);
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "RATE_LIMIT_IP_BANNED" &&
          r.streamKey === "binance:fapi" &&
          r.reason === "clean_response",
      ),
    ).toBe(true);
    expect(
      spy.checks.some((c) => c.componentId === "feed:binance:fapi" && c.status === "pass"),
    ).toBe(true);

    // OKX equivalent race (50011 + in-flight 200)
    let releaseOkxInFlight!: () => void;
    const okxInFlightGate = new Promise<void>((resolve) => {
      releaseOkxInFlight = resolve;
    });
    let okxCall = 0;
    const okxFetch: OkxFetchLike = async () => {
      okxCall += 1;
      const idx = okxCall;
      if (idx === 1) {
        await okxInFlightGate;
        return makeResponse({ ok: true, status: 200, jsonBody: { code: "0", data: [] } });
      }
      if (idx === 2) {
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: { code: "50011", msg: "Rate limit reached" },
        });
      }
      return makeResponse({
        ok: true,
        status: 200,
        jsonBody: {
          code: "0",
          data: [[String(clock - 60_000), "50000", "50100", "49900", "50050", "1", "0.01", "500", "1"]],
        },
      });
    };

    const okxFeed = new CcxtOkxFeed({
      fetchFn: okxFetch,
      now: () => clock,
      health: spy,
      okxRateLimitBackoffMs: 30_000,
    });

    const okxP1 = okxFeed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    await expect(okxFeed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 })).rejects.toThrow(/50011/);
    expect(spy.listAnomalies({ code: "RATE_LIMIT_EXCEEDED", status: "active" })).toHaveLength(1);

    clock += 170;
    releaseOkxInFlight();
    await okxP1;
    expect(spy.listAnomalies({ code: "RATE_LIMIT_EXCEEDED", status: "active" })).toHaveLength(1);

    clock += 31_000;
    await okxFeed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    expect(spy.listAnomalies({ code: "RATE_LIMIT_EXCEEDED", status: "active" })).toHaveLength(0);

    await binanceFeed.close();
    await okxFeed.close();
  });

  it("gates CCXT watchOrderBook retries and sleeps aux reconnect loop until Binance 418 cooldown expires", async () => {
    vi.useFakeTimers();
    const baseTs = 1_700_000_000_000;
    vi.setSystemTime(baseTs);

    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const spy = new StatefulSpyHealth();

    const banUntilTs = baseTs + 120_000;
    let obCalls = 0;
    let banActive = true;

    const mockWs: CcxtWsLike = {
      async watchOHLCV() {
        return [];
      },
      async watchOrderBook() {
        obCalls += 1;
        if (banActive) {
          throw new Error(
            `binanceusdm 418 I'm a Teapot {"code":-1003,"msg":"Way too many requests; IP(198.51.100.1) banned until ${banUntilTs}."}`,
          );
        }
        return {
          bids: [["50000", "2"]],
          asks: [["50001", "2"]],
          timestamp: Date.now(),
        };
      },
    };

    const feed = new CcxtBinanceUsdmFeed({
      wsClient: mockWs,
      fetchFn: async () => {
        throw new Error("skip initial REST snapshot");
      },
      now: () => Date.now(),
      health: spy,
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      health: spy,
      now: () => Date.now(),
      maxBackoffMs: 15_000,
    });

    const ac = new AbortController();
    const received: OrderBookSummaryRecord[] = [];
    const consumer = (async () => {
      for await (const rec of foundation.subscribeOrderBookSummaries(
        btcPerp.instrumentId,
        ac.signal,
      )) {
        received.push(rec);
        if (received.length >= 1) {
          ac.abort();
        }
      }
    })();

    await vi.advanceTimersByTimeAsync(100);
    expect(obCalls).toBe(1);
    expect(spy.listAnomalies({ code: "RATE_LIMIT_IP_BANNED", status: "active" })).toHaveLength(1);

    // Direct call during cooldown is blocked locally with RateLimitCooldownError without touching wsClient
    await expect(async () => {
      for await (const _rec of feed.streamOrderBookSummaries(btcPerp)) {
        // consume
      }
    }).rejects.toBeInstanceOf(RateLimitCooldownError);
    expect(obCalls).toBe(1);

    // Advance 60s (4x the 15s maxBackoffMs): zero extra attempts and zero NET_WS_RECONNECT_STORM
    await vi.advanceTimersByTimeAsync(60_000);
    expect(obCalls).toBe(1);
    expect(spy.reports.some((r) => r.code === "NET_WS_RECONNECT_STORM")).toBe(false);

    // Lift ban and advance past retryUntilTs + 1_000ms -> reconnect succeeds and resolves active anomalies
    banActive = false;
    await vi.advanceTimersByTimeAsync(62_000);
    await consumer;

    expect(obCalls).toBe(2);
    expect(received).toHaveLength(1);
    expect(received[0]?.bestBid).toBe("50000");
    expect(
      spy.resolves.some((r) => r.code === "RATE_LIMIT_IP_BANNED" && r.reason === "clean_response"),
    ).toBe(true);
    expect(
      spy.resolves.some((r) => r.code === "NET_WS_RECONNECT" && r.reason === "stream_live"),
    ).toBe(true);

    await foundation.close();
  });

  it("streams Binance mark_price, index_price, premium_index, and funding_rate via native @markPrice@1s WS without REST loadMarkets", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const capturedUrls: string[] = [];
    const listenersByType = new Map<string, Set<(event: unknown) => void>>();
    let closedCount = 0;

    const mockSocket: WebSocketLike = {
      addEventListener(type, listener) {
        let set = listenersByType.get(type);
        if (!set) {
          set = new Set();
          listenersByType.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type, listener) {
        listenersByType.get(type)?.delete(listener);
      },
      close() {
        closedCount += 1;
      },
    };

    const fetchCalls: string[] = [];
    const feed = new CcxtBinanceUsdmFeed({
      now: () => 1_700_000_006_000,
      fetchFn: async (url) => {
        fetchCalls.push(url);
        throw new Error(`Unexpected REST call: ${url}`);
      },
      markPriceWsFactory: (url) => {
        capturedUrls.push(url);
        return mockSocket;
      },
    });

    const ac = new AbortController();
    const collected: DerivativeRecord[] = [];
    const consumer = (async () => {
      for await (const rec of feed.streamDerivatives(
        btcPerp,
        ["mark_price", "index_price", "premium_index", "funding_rate"],
        ac.signal,
      )) {
        collected.push(rec);
        if (collected.length >= 4) {
          ac.abort();
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 10));
    expect(capturedUrls).toEqual(["wss://fstream.binance.com/market/ws/btcusdt@markPrice@1s"]);

    const payload = JSON.stringify({
      e: "markPriceUpdate",
      E: 1_700_000_005_000,
      s: "BTCUSDT",
      p: "50100.00",
      i: "50000.00",
      P: "50050.00",
      r: "0.00012500",
      T: 1_700_028_800_000,
    });
    for (const fn of listenersByType.get("message") ?? []) {
      fn({ data: payload });
    }

    await consumer;
    expect(fetchCalls).toEqual([]);
    expect(closedCount).toBeGreaterThanOrEqual(1);
    expect(collected.map((r) => [r.kind, r.value, r.tsEvent, r.nextFundingTs])).toEqual([
      ["mark_price", "50100", 1_700_000_005_000, undefined],
      ["index_price", "50000", 1_700_000_005_000, undefined],
      ["premium_index", "0.002", 1_700_000_005_000, undefined],
      ["funding_rate", "0.000125", 1_700_000_005_000, 1_700_028_800_000],
    ]);

    await feed.close();
  });

  it("resolves NET_WS_RECONNECT immediately when escalating to NET_WS_RECONNECT_STORM", async () => {
    const dataDir = makeTempDir();
    const spy = new StatefulSpyHealth();
    let clock = 1_700_000_000_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: new CcxtBinanceUsdmFeed({ fetchFn: async () => makeResponse({ ok: true, status: 200, jsonBody: [] }), now: () => clock }),
      health: spy,
      now: () => clock,
    });

    const update = (
      foundation as unknown as {
        updateFeedStatus: (key: string, status: Record<string, unknown>) => void;
      }
    ).updateFeedStatus.bind(foundation);

    const streamKey = "ob:BINANCE:BTC-USDT-PERP";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      clock += 10_000;
      update(streamKey, {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        kind: "orderbook_summary",
        mode: "RECONNECTING",
        reconnectAttempt: attempt,
        gapCount: 0,
        message: `Reconnect #${attempt}`,
      });
    }

    expect(
      spy.resolves.some(
        (r) =>
          r.code === "NET_WS_RECONNECT" &&
          r.streamKey === streamKey &&
          r.immediate === true &&
          r.reason === "escalated_to_storm",
      ),
    ).toBe(true);
    expect(
      spy.listAnomalies({ status: "active" }).map((a) => a.code),
    ).toEqual(["NET_WS_RECONNECT_STORM"]);

    await foundation.close();
  });

  it("does not record warn checks when deriv_poll or runPeriodicDerivPoller is aborted intentionally", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const spy = new SpyHealthReporter();
    const clock = 1_700_000_000_000;

    let markPollStarted!: () => void;
    const pollStarted = new Promise<void>((resolve) => {
      markPollStarted = resolve;
    });

    const feed = new CcxtBinanceUsdmFeed({
      now: () => clock,
      health: spy,
      derivPollIntervalMs: 60_000,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          markPollStarted();
          init?.signal?.addEventListener(
            "abort",
            () => {
              const abortErr = new Error("This operation was aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            },
            { once: true },
          );
        }),
    });

    const ac1 = new AbortController();
    const consume1 = (async () => {
      for await (const _rec of feed.streamDerivatives(btcPerp, ["open_interest"], ac1.signal)) {
        // consume
      }
    })();

    await pollStarted;
    ac1.abort();
    await consume1;

    const ac2 = new AbortController();
    let periodicStarted!: () => void;
    const waitPeriodicStart = new Promise<void>((resolve) => {
      periodicStarted = resolve;
    });
    const periodicPromise = runPeriodicDerivPoller({
      instrumentId: btcPerp.instrumentId,
      venue: "binance",
      componentId: `feed:binance:deriv_periodic_poll:${btcPerp.instrumentId}`,
      errorPrefix: "Binance",
      periodicKinds: ["open_interest_value"],
      signal: ac2.signal,
      now: () => clock,
      health: spy,
      bucketMs: 300_000,
      settleDelayMs: 15_000,
      fetchRecent: () =>
        new Promise((_resolve, reject) => {
          periodicStarted();
          ac2.signal.addEventListener(
            "abort",
            () => {
              const abortErr = new Error("This operation was aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            },
            { once: true },
          );
        }),
      onItem: () => {},
    });

    await waitPeriodicStart;
    ac2.abort();
    await periodicPromise;

    expect(spy.checks.filter((c) => c.status === "warn")).toHaveLength(0);
    await feed.close();
  });

  it("aborts hanging CCXT watchOrderBook immediately on watchdog STALE abort without blocking iter.return()", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    let obCalls = 0;
    let wsCloseCount = 0;

    const mockWs: CcxtWsLike = {
      async watchOHLCV() {
        return [];
      },
      async watchOrderBook() {
        obCalls += 1;
        if (obCalls === 1) {
          // Hang indefinitely so only raceWithAbort + resetCcxtWsClient can break out on STALE abort
          return await new Promise<never>(() => {});
        }
        return {
          bids: [["50000", "2"]],
          asks: [["50001", "2"]],
          timestamp: Date.now(),
        };
      },
      async close() {
        wsCloseCount += 1;
      },
    };

    const feed = new CcxtBinanceUsdmFeed({
      wsClient: mockWs,
      fetchFn: async () => {
        throw new Error("skip initial REST snapshot");
      },
      health: spy,
      orderBookSampleIntervalMs: 5,
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      health: spy,
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      orderBookStaleTimeoutMs: 40,
      auxStreamWatchdogIntervalMs: 10,
    });

    const ac = new AbortController();
    const received: OrderBookSummaryRecord[] = [];
    const consumer = (async () => {
      for await (const ob of foundation.subscribeOrderBookSummaries(
        "BINANCE:BTC-USDT-PERP",
        ac.signal,
      )) {
        received.push(ob);
        ac.abort();
      }
    })();

    await consumer;
    expect(obCalls).toBe(2);
    expect(wsCloseCount).toBeGreaterThanOrEqual(1);
    expect(received).toHaveLength(1);
    expect(
      spy.reports.some(
        (r) => r.code === "STREAM_STALE" && r.streamKey === "ob:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) => r.code === "STREAM_STALE" && r.streamKey === "ob:BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);

    await foundation.close();
  });

  it("clears feed:binance:deriv_poll warn back to pass on successful poll after streamDerivatives reconnects", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const spy = new SpyHealthReporter();
    const clock = 1_700_000_000_000;
    let pollCalls = 0;

    const feed = new CcxtBinanceUsdmFeed({
      now: () => clock,
      health: spy,
      derivPollIntervalMs: 60_000,
      fetchFn: async () => {
        pollCalls += 1;
        if (pollCalls === 1) {
          throw new DOMException("Upstream request timed out after 5000ms", "TimeoutError");
        }
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: { openInterest: "1234.5", time: clock },
        });
      },
    });

    // Attempt 1 fails -> records warn check
    const ac1 = new AbortController();
    const run1 = (async () => {
      for await (const _rec of feed.streamDerivatives(btcPerp, ["open_interest"], ac1.signal)) {
        // wait
      }
    })();
    for (let i = 0; i < 40 && spy.checks.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    ac1.abort();
    await run1;

    const pollChecks1 = spy.checks.filter(
      (c) => c.componentId === `feed:binance:deriv_poll:${btcPerp.instrumentId}`,
    );
    expect(pollChecks1.at(-1)?.status).toBe("warn");

    // Attempt 2 (simulating stream reconnect) succeeds -> clears warn back to pass
    const ac2 = new AbortController();
    const items: DerivativeRecord[] = [];
    for await (const rec of feed.streamDerivatives(btcPerp, ["open_interest"], ac2.signal)) {
      items.push(rec);
      ac2.abort();
    }
    expect(items).toHaveLength(1);
    const pollChecks2 = spy.checks.filter(
      (c) => c.componentId === `feed:binance:deriv_poll:${btcPerp.instrumentId}`,
    );
    expect(pollChecks2.at(-1)?.status).toBe("pass");

    await feed.close();
  });

  it("falls back to non-empty message on NET_WS_RECONNECT when native WS error event has empty message", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    let attempt = 0;
    const listeners1 = new Map<string, Set<(ev: unknown) => void>>();

    const makeMockSocket = (map: Map<string, Set<(ev: unknown) => void>>): WebSocketLike => ({
      addEventListener(type, listener) {
        let set = map.get(type);
        if (!set) {
          set = new Set();
          map.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type, listener) {
        map.get(type)?.delete(listener);
      },
      close() {},
    });

    const feed = new CcxtBinanceUsdmFeed({
      forceOrderWsFactory: () => {
        attempt += 1;
        const map = attempt === 1 ? listeners1 : new Map<string, Set<(ev: unknown) => void>>();
        const sock = makeMockSocket(map);
        if (attempt === 1) {
          setTimeout(() => {
            for (const fn of map.get("error") ?? []) {
              fn({ message: "", error: new AggregateError([new Error("")], "") });
            }
          }, 5);
        } else {
          setTimeout(() => {
            for (const fn of map.get("open") ?? []) {
              fn({});
            }
          }, 5);
        }
        return sock;
      },
      fetchFn: async () => makeResponse({ ok: true, status: 200, jsonBody: [] }),
      health: spy,
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      health: spy,
      initialBackoffMs: 5,
      maxBackoffMs: 10,
    });

    const ac = new AbortController();
    const iter = foundation.subscribeLiquidations("BINANCE:BTC-USDT-PERP", ac.signal)[Symbol.asyncIterator]();
    const nextPromise = iter.next();

    for (
      let i = 0;
      i < 40 && !spy.resolves.some((r) => r.code === "NET_WS_RECONNECT");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    ac.abort();
    await nextPromise.catch(() => {});

    const reconnect = spy.reports.find(
      (r) => r.code === "NET_WS_RECONNECT" && r.streamKey === "liq:BINANCE:BTC-USDT-PERP",
    );
    expect(reconnect).toBeDefined();
    expect(reconnect?.message.trim().length).toBeGreaterThan(0);
    expect(reconnect?.message).toContain("Binance forceOrder WebSocket error");

    await foundation.close();
  });
});
