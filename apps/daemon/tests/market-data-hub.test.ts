import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type Instrument,
  type MarketTickEvent,
  type Timeframe,
} from "@talaria/types";
import {
  DEFAULT_INSTRUMENTS,
  MultiVenueMarketFeed,
  RemoteHubMarketFeed,
  type HistoricalBarsFetchResult,
  type MarketFeed,
} from "@talaria/data-foundation";
import { ExchangeAccessBlockedError } from "@talaria/data-foundation/feeds";
import { MARKET_DATA_HUB_CONFIG_FILE, readMarketDataHubConfig } from "../src/market-data-hub.js";
import { startTalariaDaemon } from "../src/daemon.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "../../..");
const WORKSPACE_PLUGINS_DIR = path.join(WORKSPACE_ROOT, "plugins");

const TOKEN = "daemon-hub-token-777";
const BINANCE_ID = "BINANCE:BTC-USDT-PERP";
const OKX_ID = "OKX:BTC-USDT-PERP";
const BINANCE_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === BINANCE_ID)!;
const OKX_BTC: Instrument = DEFAULT_INSTRUMENTS.find((i) => i.instrumentId === OKX_ID)!;

interface HubModuleLike {
  startMarketHubServer(options: {
    readonly port: number;
    readonly authToken: string;
    readonly dataDir: string;
    readonly venueFeeds: Readonly<Record<string, MarketFeed>>;
  }): Promise<{
    readonly baseUrl: string;
    readonly wsUrl: string;
    readonly collector: {
      recordUpstreamHttpFailure(venue: string, scope: string, err: unknown): void;
    };
    close(): Promise<void>;
  }>;
}

async function loadHubModule(): Promise<HubModuleLike> {
  const url = pathToFileURL(path.join(WORKSPACE_ROOT, "apps/market-hub/dist/index.js")).href;
  return (await import(url)) as HubModuleLike;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-daemon-hub-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

class StubUpstreamFeed implements MarketFeed {
  readonly barFetchCalls: string[] = [];
  readonly bars: BarRecord[] = [];

  constructor(private readonly instruments: readonly Instrument[]) {}

  async fetchHistoricalBars(instrument: Instrument, timeframe: Timeframe) {
    return (await this.fetchHistoricalBarsWithMeta(instrument, timeframe)).bars;
  }

  async fetchHistoricalBarsWithMeta(
    instrument: Instrument,
    timeframe: Timeframe,
  ): Promise<HistoricalBarsFetchResult> {
    this.barFetchCalls.push(`${instrument.instrumentId}:${timeframe}`);
    return {
      bars: this.bars.filter(
        (b) => b.instrumentId === instrument.instrumentId && b.timeframe === timeframe,
      ),
    };
  }

  async fetchHistoricalDerivatives() {
    return [];
  }

  async *streamBars(_inst: Instrument, _tf: Timeframe, signal?: AbortSignal): AsyncGenerator<MarketTickEvent> {
    await new Promise<void>((resolve) => {
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  async discoverInstruments() {
    return this.instruments;
  }

  async close() {}
}

describe("daemon Cloud Market Data Hub configuration and wiring", () => {
  it("resolves config with env precedence over market-data-hub.json and validates errors", () => {
    const dir = makeTempDir();
    expect(readMarketDataHubConfig(dir, {})).toBeUndefined();

    writeFileSync(
      path.join(dir, MARKET_DATA_HUB_CONFIG_FILE),
      JSON.stringify({ url: "https://file-hub.example.com", token: "file-token", pingIntervalMs: 8000 }),
      "utf8",
    );
    expect(readMarketDataHubConfig(dir, {})).toEqual({
      url: "https://file-hub.example.com",
      token: "file-token",
      pingIntervalMs: 8000,
    });

    expect(
      readMarketDataHubConfig(dir, {
        TALARIA_HUB_URL: "wss://env-hub.example.com/ws/stream",
        TALARIA_HUB_TOKEN: "env-token",
      }),
    ).toEqual({
      url: "wss://env-hub.example.com/ws/stream",
      token: "env-token",
    });

    expect(() => readMarketDataHubConfig(dir, { TALARIA_HUB_URL: "https://only-url.example.com" })).toThrow(
      /TALARIA_HUB_TOKEN/,
    );
    expect(() =>
      readMarketDataHubConfig(dir, {
        TALARIA_HUB_URL: "ftp://bad.example.com",
        TALARIA_HUB_TOKEN: "tok",
      }),
    ).toThrow(/protocol/i);
  });

  it("activates RemoteHubMarketFeed when market-data-hub.json is present and keeps MultiVenueMarketFeed when absent", async () => {
    const hubMod = await loadHubModule();
    const binance = new StubUpstreamFeed([BINANCE_BTC]);
    const okx = new StubUpstreamFeed([OKX_BTC]);
    const barTs = 1_700_000_000_000;
    binance.bars.push({
      instrumentId: BINANCE_ID,
      timeframe: "1m",
      tsEvent: barTs,
      tsAvailable: barTs + 1_000,
      open: assertDecimalStr("96000.1234"),
      high: assertDecimalStr("96100.5678"),
      low: assertDecimalStr("95900.0001"),
      close: assertDecimalStr("96050.9876"),
      volume: assertDecimalStr("10.5"),
      isClosed: true,
    });

    const hub = await hubMod.startMarketHubServer({
      port: 0,
      authToken: TOKEN,
      dataDir: makeTempDir(),
      venueFeeds: { binance, okx },
    });
    cleanups.push(() => hub.close());

    // 1. With market-data-hub.json -> daemon uses RemoteHubMarketFeed and routes backfill via Hub.
    const hubDataDir = makeTempDir();
    writeFileSync(
      path.join(hubDataDir, MARKET_DATA_HUB_CONFIG_FILE),
      JSON.stringify({ url: hub.baseUrl, token: TOKEN }),
      "utf8",
    );
    const hubDaemon = await startTalariaDaemon({
      dataDir: hubDataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      port: 0,
    });
    cleanups.push(() => hubDaemon.stop());
    const hubFeed = (hubDaemon.dataFoundation as unknown as { feed: MarketFeed }).feed;
    expect(hubFeed).toBeInstanceOf(RemoteHubMarketFeed);

    const bf = await hubDaemon.dataFoundation.backfill({
      instrumentId: BINANCE_ID,
      timeframe: "1m",
      sinceTs: barTs,
      untilTs: barTs + 60_000,
    });
    expect(bf.barsIngested).toBe(1);
    expect(binance.barFetchCalls.length).toBeGreaterThanOrEqual(1);

    // Upstream OKX 451 synced via Hub health reports venue-scoped HUB_VENUE_DEGRADED (not Hub outage).
    hub.collector.recordUpstreamHttpFailure(
      "okx",
      "http:bars:OKX:BTC-USDT-PERP",
      new ExchangeAccessBlockedError({
        venue: "okx",
        scope: "rest:bars",
        status: 451,
        code: "EXCHANGE_GEO_BLOCKED",
        message: "HTTP 451 restricted location",
      }),
    );
    await (hubFeed as RemoteHubMarketFeed).fetchHubHealth();
    const active = hubDaemon.healthMonitor.listAnomalies({ status: "active" });
    expect(active.some((a) => a.code === "HUB_VENUE_DEGRADED" && a.venue === "okx")).toBe(true);
    expect(active.some((a) => a.code === "HUB_CONNECTION_LOST")).toBe(false);

    // 2. Without Hub config -> daemon transparently keeps direct MultiVenueMarketFeed.
    const directDataDir = makeTempDir();
    const directDaemon = await startTalariaDaemon({
      dataDir: directDataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      port: 0,
    });
    cleanups.push(() => directDaemon.stop());
    const directFeed = (directDaemon.dataFoundation as unknown as { feed: MarketFeed }).feed;
    expect(directFeed).toBeInstanceOf(MultiVenueMarketFeed);
  });
});
