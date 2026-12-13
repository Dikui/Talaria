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
  DownloadManager,
  FileInstrumentCatalog,
  HotStore,
  ManifestStore,
  MultiVenueMarketFeed,
  TalariaDataFoundation,
  extractOrderBookSummary,
  timeframeToMs,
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
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;

    const okxFetch: OkxFetchLike = async (url) => {
      if (url.includes("/api/v5/public/time")) {
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: { code: "0", data: [{ ts: String(clock + 6_500) }] },
        });
      }
      return makeResponse({ ok: true, status: 200, jsonBody: { code: "0", data: [] } });
    };
    const binanceFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/time")) {
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: { serverTime: clock + 3_000 },
        });
      }
      return makeResponse({ ok: true, status: 200, jsonBody: [] });
    };

    const router = new MultiVenueMarketFeed({
      health: spy,
      now: () => clock,
      okxOptions: { fetchFn: okxFetch },
      binanceOptions: { fetchFn: binanceFetch },
    });

    await router.checkClockSkew();

    const skewReports = spy.reports.filter((r) => r.code === "NET_CLOCK_SKEW");
    expect(skewReports).toHaveLength(2);
    expect(skewReports.find((r) => r.venue === "okx")?.severity).toBe("error");
    expect(skewReports.find((r) => r.venue === "binance")?.severity).toBe("warn");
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
      clockSkewCheckIntervalMs: 0,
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
      clockSkewCheckIntervalMs: 0,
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

    // 4) Archive fetch failure -> structured DATA_GAP_OR_DEGRADED + degraded=true (never silent)
    mode = "archive_fail";
    const archiveFailRes = await feed.fetchHistoricalBarsWithMeta(okxPerp, "1m", {
      sinceTs: clock - 45 * 86_400_000,
      untilTs: clock,
    });
    expect(archiveFailRes.degraded).toBe(true);
    expect(
      spy.reports.some(
        (r) => r.code === "DATA_GAP_OR_DEGRADED" && r.streamKey === "okx:archive:BTC-USDT-SWAP",
      ),
    ).toBe(true);

    await feed.close();
  });

  it("runs periodic non-blocking clock-skew checks and emits/resolves NET_CLOCK_SKEW", async () => {
    const spy = new SpyHealthReporter();
    let clock = 1_700_000_000_000;
    let driftMs = 2_500;

    const binanceFetch: BinanceFetchLike = async () =>
      makeResponse({
        ok: true,
        status: 200,
        jsonBody: { serverTime: clock + driftMs },
      });

    const feed = new CcxtBinanceUsdmFeed({
      fetchFn: binanceFetch,
      now: () => clock,
      health: spy,
      clockSkewCheckIntervalMs: 20,
    });

    await new Promise((r) => setTimeout(r, 35));
    expect(
      spy.reports.some(
        (r) => r.code === "NET_CLOCK_SKEW" && r.severity === "warn" && r.venue === "binance",
      ),
    ).toBe(true);

    driftMs = 6_000;
    await feed.checkClockSkew();
    expect(
      spy.reports.some(
        (r) => r.code === "NET_CLOCK_SKEW" && r.severity === "error" && r.venue === "binance",
      ),
    ).toBe(true);

    driftMs = 500;
    await feed.checkClockSkew();
    expect(
      spy.resolves.some((r) => r.code === "NET_CLOCK_SKEW" && r.venue === "binance"),
    ).toBe(true);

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

  it("reports DATA_GAP_OR_DEGRADED, STORAGE_FLUSH_FAILED, STORAGE_HOT_BACKLOG, and DOWNLOAD_JOB_FAILED with recovery", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    let clock = t0 + 180_000;
    let returnDegraded = true;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalBarsWithMeta(instrument: Instrument, timeframe: Timeframe, opts?: HistoricalQueryOptions) {
        if (returnDegraded) {
          return {
            bars: [makeBar(instrument.instrumentId, timeframe, t0, clock)],
            degraded: true,
          };
        }
        return {
          bars: [
            makeBar(instrument.instrumentId, timeframe, t0, clock),
            makeBar(instrument.instrumentId, timeframe, t0 + 60_000, clock),
          ],
          coveredRanges: [{ startTs: opts?.sinceTs ?? t0, endTs: t0 + 120_000 }],
          degraded: false,
        };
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

    // 1) Degraded historical fetch -> DATA_GAP_OR_DEGRADED warn, then resolved on clean refresh
    await foundation.backfill({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      sinceTs: t0,
      untilTs: t0 + 120_000,
    });
    expect(
      spy.reports.some(
        (r) =>
          r.code === "DATA_GAP_OR_DEGRADED" &&
          r.severity === "warn" &&
          r.instrumentId === "BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);

    // 2) Hot backlog exceeds threshold (2 bars in hotStore) -> STORAGE_HOT_BACKLOG error
    await foundation.ingestBar(makeBar("BINANCE:BTC-USDT-PERP", "1m", t0 + 60_000, clock));
    expect(
      spy.reports.some(
        (r) => r.code === "STORAGE_HOT_BACKLOG" && r.severity === "error" && r.category === "storage",
      ),
    ).toBe(true);

    // 3) flushColdStore failure -> STORAGE_FLUSH_FAILED error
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

    // 4) Subsequent flush succeeds -> resolves both STORAGE_FLUSH_FAILED and STORAGE_HOT_BACKLOG
    failFlush = false;
    await foundation.flushColdStore();
    expect(spy.resolves.some((r) => r.code === "STORAGE_FLUSH_FAILED")).toBe(true);
    expect(spy.resolves.some((r) => r.code === "STORAGE_HOT_BACKLOG")).toBe(true);

    // 5) Clean historical fetch -> resolves DATA_GAP_OR_DEGRADED
    returnDegraded = false;
    await foundation.backfill({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      sinceTs: t0,
      untilTs: t0 + 120_000,
    });
    expect(
      spy.resolves.some(
        (r) => r.code === "DATA_GAP_OR_DEGRADED" && r.instrumentId === "BINANCE:BTC-USDT-PERP",
      ),
    ).toBe(true);

    await foundation.close();

    // 6) DownloadManager job failure -> DOWNLOAD_JOB_FAILED error (and resolves on resume completion)
    const dmDir = makeTempDir();
    const dmSpy = new SpyHealthReporter();
    const catalog = new FileInstrumentCatalog(dmDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const hot = new HotStore(dmDir);
    const manifest = new ManifestStore(dmDir);
    let failDownload = true;

    const dm = new DownloadManager({
      dataDir: dmDir,
      hotStore: hot,
      manifestStore: manifest,
      health: dmSpy,
      now: () => clock,
      runner: {
        resolveInstrument: () => btc,
        backfillChunk: async () => {
          if (failDownload) {
            throw new Error("Upstream 503 during chunk");
          }
          return 1;
        },
        backfillDerivativesChunk: async () => 0,
        flushColdStore: async () => {},
      },
    });

    const job = await dm.enqueue({
      instrumentId: btc.instrumentId,
      timeframes: ["1m"],
      rangePreset: "incremental",
      startTs: t0,
      endTs: t0 + 60_000,
      includeDerivatives: false,
    });
    await dm.waitForIdle();

    expect(dm.getJob(job.jobId)?.state).toBe("FAILED");
    expect(
      dmSpy.reports.some(
        (r) =>
          r.code === "DOWNLOAD_JOB_FAILED" &&
          r.severity === "error" &&
          r.category === "storage" &&
          r.instrumentId === btc.instrumentId &&
          r.streamKey === `download:${job.jobId}`,
      ),
    ).toBe(true);

    failDownload = false;
    await dm.control(job.jobId, "resume");
    await dm.waitForIdle();
    expect(dm.getJob(job.jobId)?.state).toBe("COMPLETED");
    expect(
      dmSpy.resolves.some(
        (r) => r.code === "DOWNLOAD_JOB_FAILED" && r.streamKey === `download:${job.jobId}`,
      ),
    ).toBe(true);

    await dm.close();
    hot.close();
    manifest.close();
  });

  it("preserves TalariaDataFoundation clockSkewTimer across flushColdStore and compactColdPartitions", async () => {
    const dataDir = makeTempDir();
    const spy = new SpyHealthReporter();
    let clock = Date.UTC(2025, 0, 1, 1, 0, 0);
    let clockChecks = 0;

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async checkClockSkew() {
        clockChecks += 1;
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      health: spy,
      now: () => clock,
      clockSkewCheckIntervalMs: 25,
    });

    await foundation.ingestBar(makeBar("BINANCE:BTC-USDT-PERP", "1m", Date.UTC(2025, 0, 1), clock));
    await foundation.flushColdStore();
    await foundation.compactColdPartitions();

    const checksAfterFlush = clockChecks;
    await new Promise((r) => setTimeout(r, 80));
    expect(clockChecks).toBeGreaterThan(checksAfterFlush);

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
      clockSkewCheckIntervalMs: 0,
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

  it("resolves OKX DATA_GAP_OR_DEGRADED across partial candle, series, funding-history, and Rubik recovery", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const okxPerp = catalog.get("OKX:BTC-USDT-PERP")!;
    const spy = new SpyHealthReporter();
    const clock = 1_700_000_000_000;
    let shouldFail = true;
    let candleCall = 0;

    const okxFetch: OkxFetchLike = async (url) => {
      if (url.includes("/api/v5/market/history-candles") || url.includes("/api/v5/market/candles")) {
        candleCall += 1;
        if (shouldFail) {
          if (candleCall === 1) {
            const page1 = Array.from({ length: 100 }, (_, i) => [
              String(clock - (i + 1) * 60_000),
              "50000",
              "50100",
              "49900",
              "50050",
              "1",
              "0.01",
              "500",
              "1",
            ]);
            return makeResponse({ ok: true, status: 200, jsonBody: { code: "0", data: page1 } });
          }
          return makeResponse({ ok: false, status: 500 });
        }
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: {
            code: "0",
            data: [[String(clock - 60_000), "50000", "50100", "49900", "50050", "1", "0.01", "500", "1"]],
          },
        });
      }
      if (url.includes("/api/v5/market/history-mark-price-candles")) {
        if (shouldFail) {
          return makeResponse({ ok: false, status: 500 });
        }
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: {
            code: "0",
            data: [[String(clock - 300_000), "50000", "50100", "49900", "50050"]],
          },
        });
      }
      if (url.includes("/api/v5/public/funding-rate-history")) {
        if (shouldFail) {
          return makeResponse({ ok: false, status: 500 });
        }
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: {
            code: "0",
            data: [{ fundingRate: "0.0001", fundingTime: String(clock - 3_600_000) }],
          },
        });
      }
      if (url.includes("/api/v5/rubik/stat/")) {
        if (shouldFail) {
          return makeResponse({ ok: false, status: 500 });
        }
        return makeResponse({
          ok: true,
          status: 200,
          jsonBody: {
            code: "0",
            data: [[String(clock - 300_000), "1000", "1000", "50000000"]],
          },
        });
      }
      return makeResponse({ ok: true, status: 200, jsonBody: { code: "0", data: [] } });
    };

    const feed = new CcxtOkxFeed({
      fetchFn: okxFetch,
      now: () => clock,
      health: spy,
      clockSkewCheckIntervalMs: 0,
    });

    // Degraded calls
    const degradedBars = await feed.fetchHistoricalBarsWithMeta(okxPerp, "1m", { limit: 200 });
    expect(degradedBars.degraded).toBe(true);
    await feed.fetchHistoricalDerivatives(
      okxPerp,
      ["mark_price", "funding_rate", "open_interest"],
      { sinceTs: clock - 3_600_000, untilTs: clock },
    );

    const expectedKeys = [
      "OKX:BTC-USDT-PERP:1m",
      "okx:series:BTC-USDT-SWAP:/api/v5/market/history-mark-price-candles",
      "okx:funding:BTC-USDT-SWAP",
      "okx:rubik:/api/v5/rubik/stat/contracts/open-interest-history?instId=BTC-USDT-SWAP",
    ];
    for (const key of expectedKeys) {
      expect(
        spy.reports.some((r) => r.code === "DATA_GAP_OR_DEGRADED" && r.streamKey === key),
      ).toBe(true);
    }

    // Recovery calls -> resolve all 4 streamKeys
    shouldFail = false;
    const cleanBars = await feed.fetchHistoricalBarsWithMeta(okxPerp, "1m", { limit: 1 });
    expect(cleanBars.degraded).toBe(false);
    await feed.fetchHistoricalDerivatives(
      okxPerp,
      ["mark_price", "funding_rate", "open_interest"],
      { sinceTs: clock - 3_600_000, untilTs: clock },
    );

    for (const key of expectedKeys) {
      expect(
        spy.resolves.some((r) => r.code === "DATA_GAP_OR_DEGRADED" && r.streamKey === key),
      ).toBe(true);
      expect(
        spy.checks.some((c) => c.componentId === `feed:${key}` && c.status === "pass"),
      ).toBe(true);
    }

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

  it("hydrates restored rate-limit anomalies across feed restarts and allows immediate recovery probes", async () => {
    const dataDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dataDir);
    const btcPerp = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const okxPerp = catalog.get("OKX:BTC-USDT-PERP")!;
    const clock = Date.UTC(2026, 0, 15, 12, 0, 0);
    const spy = new StatefulSpyHealth();

    spy.seedActive({
      code: "RATE_LIMIT_IP_BANNED",
      category: "rate_limit",
      severity: "critical",
      sourceLayer: "data-foundation",
      venue: "binance",
      streamKey: "binance:fapi",
      message: "Binance FAPI IP banned (HTTP 418)",
      metadata: {
        componentId: "feed:binance:fapi",
        market: "fapi",
        status: 418,
        retryUntilTs: clock + 3_600_000,
      },
      ts: clock - 10_000,
    });
    spy.seedActive({
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "binance",
      streamKey: "binance:fapi",
      message: "Binance FAPI weight approaching limit",
      metadata: {
        componentId: "feed:binance:fapi:weight",
        market: "fapi",
      },
      ts: clock - 10_000,
    });
    spy.seedActive({
      code: "RATE_LIMIT_EXCEEDED",
      category: "rate_limit",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: "okx",
      streamKey: "okx:rest",
      message: "OKX HTTP 429 rate limit exceeded",
      metadata: {
        componentId: "feed:okx:rest",
      },
      ts: clock - 10_000,
    });

    const binanceFeed = new CcxtBinanceUsdmFeed({
      fetchFn: async () =>
        makeResponse({
          ok: true,
          status: 200,
          headers: { "X-MBX-USED-WEIGHT-1M": "100" },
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
        }),
      now: () => clock,
      health: spy,
      clockSkewCheckIntervalMs: 0,
    });

    const okxFeed = new CcxtOkxFeed({
      fetchFn: async () =>
        makeResponse({
          ok: true,
          status: 200,
          jsonBody: {
            code: "0",
            data: [[String(clock - 60_000), "50000", "50100", "49900", "50050", "1", "0.01", "500", "1"]],
          },
        }),
      now: () => clock,
      health: spy,
      clockSkewCheckIntervalMs: 0,
    });

    // Must not self-block with a restored retryUntilTs; clean 200 OK resolves all three restored anomalies
    const binanceBars = await binanceFeed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    expect(binanceBars).toHaveLength(1);
    const okxBars = await okxFeed.fetchHistoricalBars(okxPerp, "1m", { limit: 1 });
    expect(okxBars).toHaveLength(1);

    expect(
      spy.resolves.some(
        (r) =>
          r.code === "RATE_LIMIT_IP_BANNED" &&
          r.streamKey === "binance:fapi" &&
          r.reason === "clean_response",
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "RATE_LIMIT_APPROACHING" &&
          r.streamKey === "binance:fapi" &&
          r.reason === "weight_below_threshold",
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "RATE_LIMIT_EXCEEDED" &&
          r.streamKey === "okx:rest" &&
          r.reason === "clean_response",
      ),
    ).toBe(true);
    expect(spy.listAnomalies({ status: "active" })).toHaveLength(0);

    await binanceFeed.close();
    await okxFeed.close();
  });

  it("reconciles restored TalariaDataFoundation and DownloadManager health anomalies across restarts", async () => {
    const t0 = Date.UTC(2025, 0, 1, 0, 0, 0);
    const clock = t0 + 180_000;

    // Read-only instance must never resolve or mutate restored health anomalies
    const readOnlySpy = new StatefulSpyHealth();
    readOnlySpy.seedActive({
      code: "DATA_GAP_OR_DEGRADED",
      category: "data_integrity",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1d",
      message: "Session history fetch failed for BINANCE:BTC-USDT-PERP (1d)",
      metadata: { timeframe: "1d", source: "fetch" },
      ts: clock - 60_000,
    });
    const roFoundation = new TalariaDataFoundation({
      dataDir: makeTempDir(),
      readOnly: true,
      health: readOnlySpy,
      now: () => clock,
    });
    expect(readOnlySpy.resolves).toHaveLength(0);
    expect(readOnlySpy.listAnomalies({ status: "active" })).toHaveLength(1);
    await roFoundation.close();

    // Writable TalariaDataFoundation reconciles session-fetch, hot-backlog, gap, and flush-failed anomalies
    const dataDir = makeTempDir();
    const spy = new StatefulSpyHealth();
    spy.seedActive({
      code: "DATA_GAP_OR_DEGRADED",
      category: "data_integrity",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1d",
      message: "Session history fetch failed for BINANCE:BTC-USDT-PERP (1d)",
      metadata: { timeframe: "1d", source: "fetch" },
      ts: clock - 60_000,
    });
    spy.seedActive({
      code: "DATA_GAP_OR_DEGRADED",
      category: "data_integrity",
      severity: "warn",
      sourceLayer: "data-foundation",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1m",
      message: "Gap backfill failed for BINANCE:BTC-USDT-PERP (1m)",
      metadata: { timeframe: "1m", source: "gap" },
      ts: clock - 60_000,
    });
    spy.seedActive({
      code: "STORAGE_HOT_BACKLOG",
      category: "storage",
      severity: "error",
      sourceLayer: "data-foundation",
      streamKey: "hot_store",
      message: "Hot-store backlog exceeded",
      metadata: { componentId: "storage:hot_store" },
      ts: clock - 60_000,
    });
    spy.seedActive({
      code: "STORAGE_FLUSH_FAILED",
      category: "storage",
      severity: "error",
      sourceLayer: "data-foundation",
      streamKey: "cold_store",
      message: "Cold-store flush failed",
      metadata: { componentId: "storage:cold_store" },
      ts: clock - 60_000,
    });

    const cleanFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalBarsWithMeta(
        instrument: Instrument,
        timeframe: Timeframe,
        opts?: HistoricalQueryOptions,
      ) {
        return {
          bars: [
            makeBar(instrument.instrumentId, timeframe, t0, clock),
            makeBar(instrument.instrumentId, timeframe, t0 + 60_000, clock),
          ],
          coveredRanges: [{ startTs: opts?.sinceTs ?? t0, endTs: t0 + 180_000 }],
          degraded: false,
        };
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: cleanFeed,
      health: spy,
      now: () => clock,
      clockSkewCheckIntervalMs: 0,
    });

    // Startup resolves stale session fetch and cleared hot backlog immediately, while keeping gap and flush_failed
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "DATA_GAP_OR_DEGRADED" &&
          r.streamKey === "BINANCE:BTC-USDT-PERP:1d" &&
          r.reason === "session_reset_on_startup" &&
          r.immediate === true,
      ),
    ).toBe(true);
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "STORAGE_HOT_BACKLOG" &&
          r.streamKey === "hot_store" &&
          r.reason === "flush_cleared_backlog",
      ),
    ).toBe(true);
    expect(spy.listAnomalies({ status: "active" }).map((a) => a.code).sort()).toEqual([
      "DATA_GAP_OR_DEGRADED",
      "STORAGE_FLUSH_FAILED",
    ]);

    await foundation.refreshMarketData("BINANCE:BTC-USDT-PERP", "1m", 10);
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "DATA_GAP_OR_DEGRADED" &&
          r.streamKey === "BINANCE:BTC-USDT-PERP:1m" &&
          r.reason === "gaps_healed",
      ),
    ).toBe(true);

    await foundation.ingestBar(makeBar("BINANCE:BTC-USDT-PERP", "1m", t0 + 120_000, clock));
    await foundation.flushColdStore();
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "STORAGE_FLUSH_FAILED" &&
          r.streamKey === "cold_store" &&
          r.reason === "flush_succeeded",
      ),
    ).toBe(true);
    expect(spy.listAnomalies({ status: "active" })).toHaveLength(0);
    await foundation.close();

    // DownloadManager startup reconciliation across restart
    const dmDir = makeTempDir();
    const catalog = new FileInstrumentCatalog(dmDir);
    const btc = catalog.get("BINANCE:BTC-USDT-PERP")!;
    const hot1 = new HotStore(dmDir);
    const manifest1 = new ManifestStore(dmDir);
    const dmSpy1 = new StatefulSpyHealth();

    const dm1 = new DownloadManager({
      dataDir: dmDir,
      hotStore: hot1,
      manifestStore: manifest1,
      health: dmSpy1,
      now: () => clock,
      runner: {
        resolveInstrument: () => btc,
        backfillChunk: async () => {
          throw new Error("Upstream 503 during chunk");
        },
        backfillDerivativesChunk: async () => 0,
        flushColdStore: async () => {},
      },
    });
    const failedJob = await dm1.enqueue({
      instrumentId: btc.instrumentId,
      timeframes: ["1m"],
      rangePreset: "incremental",
      startTs: t0,
      endTs: t0 + 60_000,
      includeDerivatives: false,
    });
    await dm1.waitForIdle();
    expect(dm1.getJob(failedJob.jobId)?.state).toBe("FAILED");
    const persistedReport = dmSpy1.reports.find((r) => r.code === "DOWNLOAD_JOB_FAILED")!;
    await dm1.close();
    hot1.close();
    manifest1.close();

    const hot2 = new HotStore(dmDir);
    const manifest2 = new ManifestStore(dmDir);
    const dmSpy2 = new StatefulSpyHealth();
    dmSpy2.seedActive(persistedReport);
    dmSpy2.seedActive({
      code: "DOWNLOAD_JOB_FAILED",
      category: "storage",
      severity: "error",
      sourceLayer: "data-foundation",
      venue: btc.venue,
      instrumentId: btc.instrumentId,
      streamKey: "download:dl-missing-job",
      message: "Orphan failed job",
      metadata: { jobId: "dl-missing-job" },
      ts: clock - 60_000,
    });

    const dm2 = new DownloadManager({
      dataDir: dmDir,
      hotStore: hot2,
      manifestStore: manifest2,
      health: dmSpy2,
      now: () => clock,
      runner: {
        resolveInstrument: () => btc,
        backfillChunk: async () => 1,
        backfillDerivativesChunk: async () => 0,
        flushColdStore: async () => {},
      },
    });

    // Missing job is reconciled immediately on startup; persisted FAILED job stays active until resumed
    expect(
      dmSpy2.resolves.some(
        (r) =>
          r.code === "DOWNLOAD_JOB_FAILED" &&
          r.streamKey === "download:dl-missing-job" &&
          r.reason === "download_job_state_reconciled",
      ),
    ).toBe(true);
    expect(dmSpy2.listAnomalies({ status: "active" })).toHaveLength(1);

    await dm2.control(failedJob.jobId, "resume");
    await dm2.waitForIdle();
    expect(dm2.getJob(failedJob.jobId)?.state).toBe("COMPLETED");
    expect(
      dmSpy2.resolves.some(
        (r) =>
          r.code === "DOWNLOAD_JOB_FAILED" &&
          r.streamKey === `download:${failedJob.jobId}` &&
          r.reason === "download_job_completed",
      ),
    ).toBe(true);
    expect(dmSpy2.listAnomalies({ status: "active" })).toHaveLength(0);

    await dm2.close();
    hot2.close();
    manifest2.close();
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
    let binanceClockChecks = 0;
    const binanceFetch: BinanceFetchLike = async (url) => {
      if (url.includes("/fapi/v1/time")) {
        binanceClockChecks += 1;
        return makeResponse({ ok: true, status: 200, jsonBody: { serverTime: clock } });
      }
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
      clockSkewCheckIntervalMs: 0,
    });

    const p1 = binanceFeed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 });
    await expect(binanceFeed.fetchHistoricalBars(btcPerp, "1m", { limit: 1 })).rejects.toThrow(/418/);
    expect(spy.listAnomalies({ code: "RATE_LIMIT_IP_BANNED", status: "active" })).toHaveLength(1);

    // 170ms later the older in-flight request resolves 200 -> must NOT clear RATE_LIMIT_IP_BANNED or check clock skew
    clock += 170;
    releaseBinanceInFlight();
    await p1;
    await binanceFeed.checkClockSkew();
    expect(binanceClockChecks).toBe(0);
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
      clockSkewCheckIntervalMs: 0,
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
    let clockSkewCalls = 0;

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
      fetchFn: async (url) => {
        if (url.includes("/fapi/v1/depth")) {
          throw new Error("skip initial REST snapshot");
        }
        if (url.includes("/fapi/v1/time")) {
          clockSkewCalls += 1;
        }
        return makeResponse({ ok: true, status: 200, jsonBody: { serverTime: Date.now() } });
      },
      now: () => Date.now(),
      health: spy,
      clockSkewCheckIntervalMs: 0,
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      health: spy,
      now: () => Date.now(),
      clockSkewCheckIntervalMs: 0,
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

    // Direct call during cooldown is blocked locally with RateLimitCooldownError without touching wsClient or clock skew
    await feed.checkClockSkew();
    expect(clockSkewCalls).toBe(0);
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
      clockSkewCheckIntervalMs: 0,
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
      clockSkewCheckIntervalMs: 0,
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
      clockSkewCheckIntervalMs: 0,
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

  it("resolves session history DATA_GAP_OR_DEGRADED (source: fetch) via clean local queryPit or sessionFetchAnomalyTtlMs expiry", async () => {
    const h1Ms = timeframeToMs("1h");
    const t0 = Math.floor(1_760_000_000_000 / h1Ms) * h1Ms;
    const targetId = "BINANCE:BTC-USDT-PERP";
    const bars = Array.from({ length: 30 }, (_, i) =>
      makeBar(targetId, "1h", t0 + i * h1Ms, t0 + (i + 1) * h1Ms, String(90_000 + i)),
    );
    const nowTs = t0 + 30 * h1Ms + 1_000;

    // (a) Clean local queryPit resolves session fetch anomaly when view has no unhealed gaps
    const dataDirA = makeTempDir();
    const spyA = new StatefulSpyHealth();
    let fetchCallsA = 0;
    const feedA: MarketFeed = {
      async fetchHistoricalBars() {
        fetchCallsA += 1;
        throw new DOMException("Upstream request timed out after 5000ms", "TimeoutError");
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };
    const foundationA = new TalariaDataFoundation({
      dataDir: dataDirA,
      feed: feedA,
      health: spyA,
      autoBackfillOnEmpty: true,
      sessionFetchAnomalyTtlMs: 0,
      degradedFetchCooldownMs: 30_000,
      now: () => nowTs,
      clockSkewCheckIntervalMs: 0,
    });
    await foundationA.promoteToArchivedDataset(targetId, "manual_ingest");
    for (const bar of bars.slice(20)) {
      await foundationA.ingestBar(bar);
    }

    await foundationA.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: t0 + 20 * h1Ms,
      includeDerivatives: false,
    });
    expect(fetchCallsA).toBe(1);
    expect(spyA.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(1);

    // Subsequent clean local query on the same timeframe resolves source:"fetch" with 0 exchange calls
    const cleanView = await foundationA.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: t0 + 29 * h1Ms + 1,
      includeDerivatives: false,
    });
    expect(cleanView.bars).toHaveLength(5);
    expect(fetchCallsA).toBe(1);
    expect(
      spyA.resolves.some(
        (r) =>
          r.code === "DATA_GAP_OR_DEGRADED" &&
          r.streamKey === `${targetId}:1h` &&
          r.reason === "local_view_clean",
      ),
    ).toBe(true);
    expect(spyA.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(0);
    await foundationA.close();

    // (b) When user switches away (no further queries on 1h), sessionFetchAnomalyTtlMs expires and resolves it
    const dataDirB = makeTempDir();
    const spyB = new StatefulSpyHealth();
    const feedB: MarketFeed = {
      async fetchHistoricalBars() {
        throw new DOMException("Upstream request timed out after 5000ms", "TimeoutError");
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };
    const foundationB = new TalariaDataFoundation({
      dataDir: dataDirB,
      feed: feedB,
      health: spyB,
      autoBackfillOnEmpty: true,
      sessionFetchAnomalyTtlMs: 40,
      degradedFetchCooldownMs: 30_000,
      now: () => nowTs,
      clockSkewCheckIntervalMs: 0,
    });
    await foundationB.promoteToArchivedDataset(targetId, "manual_ingest");
    for (const bar of bars.slice(20)) {
      await foundationB.ingestBar(bar);
    }
    await foundationB.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: t0 + 20 * h1Ms,
      includeDerivatives: false,
    });
    expect(spyB.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(1);

    for (
      let i = 0;
      i < 40 && spyB.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" }).length > 0;
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(
      spyB.resolves.some(
        (r) =>
          r.code === "DATA_GAP_OR_DEGRADED" &&
          r.streamKey === `${targetId}:1h` &&
          r.reason === "session_fetch_cooldown_expired",
      ),
    ).toBe(true);
    expect(spyB.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(0);
    await foundationB.close();
  });

  it("keeps DATA_GAP_OR_DEGRADED active across local_view_clean and session_fetch_cooldown_expired when source: gap is still active on the same streamKey", async () => {
    const dataDir = makeTempDir();
    const spy = new StatefulSpyHealth();
    const h1Ms = timeframeToMs("1h");
    const t0 = Math.floor(1_760_000_000_000 / h1Ms) * h1Ms;
    const targetId = "BINANCE:BTC-USDT-PERP";
    const nowTs = t0 + 24 * h1Ms + 1_000;

    const feed: MarketFeed = {
      async fetchHistoricalBars() {
        throw new DOMException("Upstream request timed out after 5000ms", "TimeoutError");
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      health: spy,
      autoBackfillOnEmpty: true,
      sessionFetchAnomalyTtlMs: 30,
      degradedFetchCooldownMs: 30_000,
      now: () => nowTs,
      clockSkewCheckIntervalMs: 0,
    });
    await foundation.promoteToArchivedDataset(targetId, "manual_ingest");
    // Ingest indices 15..17 and 19..23 (missing bar 18 -> real internal gap)
    for (const idx of [15, 16, 17, 19, 20, 21, 22, 23]) {
      await foundation.ingestBar(
        makeBar(targetId, "1h", t0 + idx * h1Ms, t0 + (idx + 1) * h1Ms, String(90_000 + idx)),
      );
    }

    // 1. Live strict query detects unhealed gap [18] -> sets source:"gap"
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 10,
      strictCutoff: true,
      includeDerivatives: false,
    });
    // 2. Scroll older than local coverage -> session fetch timeout sets source:"fetch" + 30ms TTL
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: t0 + 15 * h1Ms,
      includeDerivatives: false,
    });
    expect(spy.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(1);

    // Wait past 30ms TTL -> session_fetch_cooldown_expired must NOT resolve DATA_GAP_OR_DEGRADED while gap remains
    await new Promise((r) => setTimeout(r, 70));
    expect(spy.resolves.some((r) => r.code === "DATA_GAP_OR_DEGRADED")).toBe(false);
    expect(spy.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(1);

    // Clean local subrange [19..23] query must NOT resolve DATA_GAP_OR_DEGRADED while source:"gap" remains active
    const subView = await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 5,
      beforeTs: t0 + 23 * h1Ms + 1,
      includeDerivatives: false,
    });
    expect(subView.bars).toHaveLength(5);
    expect(spy.resolves.some((r) => r.code === "DATA_GAP_OR_DEGRADED")).toBe(false);
    expect(spy.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(1);

    // Heal missing bar 18 and reconcile -> now DATA_GAP_OR_DEGRADED resolves cleanly
    await foundation.ingestBar(
      makeBar(targetId, "1h", t0 + 18 * h1Ms, t0 + 19 * h1Ms, String(90_018)),
    );
    await foundation.queryPit({
      instrumentId: targetId,
      timeframe: "1h",
      cutoffTs: nowTs,
      limitBars: 9,
      strictCutoff: true,
      includeDerivatives: false,
    });
    expect(
      spy.resolves.some(
        (r) =>
          r.code === "DATA_GAP_OR_DEGRADED" &&
          r.streamKey === `${targetId}:1h` &&
          r.reason === "gaps_healed",
      ),
    ).toBe(true);
    expect(spy.listAnomalies({ code: "DATA_GAP_OR_DEGRADED", status: "active" })).toHaveLength(0);

    await foundation.close();
  });
});
