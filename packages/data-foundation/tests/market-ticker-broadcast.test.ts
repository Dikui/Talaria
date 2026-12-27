import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type MarketTickerSnapshot } from "@talaria/types";
import {
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  FixtureMarketFeed,
  TalariaDataFoundation,
  type WebSocketLike,
} from "../src/index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-l0-tickers-"));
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

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: "open" | "message" | "error" | "close", event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code: 1000 });
  }
}

function makeResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async text() {
      return JSON.stringify(body);
    },
    async json() {
      return body;
    },
    async arrayBuffer() {
      return new TextEncoder().encode(JSON.stringify(body)).buffer;
    },
  };
}

describe("L0 market ticker broadcasts and batch snapshots", () => {
  it("retries a timed out OKX ticker read only once", async () => {
    let calls = 0;
    const feed = new CcxtOkxFeed({
      retryRestPoll: true,
      fetchFn: async () => {
        calls += 1;
        throw new DOMException("request timed out", "TimeoutError");
      },
    });
    cleanups.push(() => feed.close());
    await expect(feed.fetchMarketTickerSnapshots("okx")).rejects.toThrow(/timed out/);
    expect(calls).toBe(2);
  });

  it.each(["binance", "okx"])("retries a reset once and stops on HTTP 429 for %s", async (venue) => {
    let calls = 0;
    const fetchFn = async (url: string) => {
      if (/ticker\/24hr|market\/tickers/.test(url)) {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("TLS handshake interrupted"), { code: "ECONNRESET" });
        }
        return new Response("{}", { status: 429 });
      }
      return new Response("[]");
    };
    const feed = venue === "binance"
      ? new CcxtBinanceUsdmFeed({ fetchFn, retryRestPoll: true })
      : new CcxtOkxFeed({ fetchFn, retryRestPoll: true });
    cleanups.push(() => feed.close());
    await expect(feed.fetchMarketTickerSnapshots(venue)).rejects.toThrow(/429|rate limit/i);
    await expect(feed.fetchMarketTickerSnapshots(venue)).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it("merges Binance REST 24hr tickers and premiumIndex while skipping delivery contracts", async () => {
    const feed = new CcxtBinanceUsdmFeed({
      now: () => 1_700_000_000_500,
      fetchFn: async (url) => {
        if (url.includes("/fapi/v1/ticker/24hr")) {
          return makeResponse([
            {
              symbol: "BTCUSDT",
              lastPrice: "95100.5",
              priceChangePercent: "4.25",
              quoteVolume: "1200000000",
              volume: "12600",
              closeTime: 1_700_000_000_000,
            },
            {
              symbol: "BTCUSDT_260626",
              lastPrice: "96000",
              priceChangePercent: "5",
              quoteVolume: "9000000",
            },
            {
              symbol: "BADUSDT",
              lastPrice: "-1",
              priceChangePercent: "1",
              quoteVolume: "100",
            },
          ]);
        }
        if (url.includes("/fapi/v1/premiumIndex")) {
          return makeResponse([
            {
              symbol: "BTCUSDT",
              markPrice: "95102.0",
              indexPrice: "95099.5",
              lastFundingRate: "-0.00075",
              nextFundingTime: 1_700_028_800_000,
              time: 1_700_000_000_100,
            },
          ]);
        }
        return makeResponse([]);
      },
    });
    cleanups.push(() => feed.close());

    const snaps = await feed.fetchMarketTickerSnapshots("binance");
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      contractType: "perpetual",
      lastPrice: "95100.5",
      markPrice: "95102",
      indexPrice: "95099.5",
      fundingRate: "-0.00075",
      nextFundingTs: 1_700_028_800_000,
      priceChangePct24h: "4.25",
      quoteVolume24h: "1200000000",
      baseVolume24h: "12600",
    });
  });

  it("streams Binance combined !ticker@arr and !markPrice@arr@1s and rotates on max lifetime", async () => {
    const sockets: FakeWebSocket[] = [];
    const feed = new CcxtBinanceUsdmFeed({
      now: () => 1_700_000_001_000,
      tickerWsMaxLifetimeMs: 80,
      tickerWsFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    cleanups.push(() => feed.close());

    const ac = new AbortController();
    const collected: (readonly MarketTickerSnapshot[])[] = [];
    const done = (async () => {
      for await (const batch of feed.streamMarketTickers("binance", ac.signal)) {
        collected.push(batch);
      }
    })();

    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("?streams=!ticker@arr/!markPrice@arr@1s");

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "!ticker@arr",
        data: [
          {
            e: "24hrTicker",
            E: 1_700_000_001_000,
            s: "SOLUSDT",
            c: "205.5",
            P: "8.2",
            q: "350000000",
            v: "1700000",
          },
          {
            e: "24hrTicker",
            E: 1_700_000_001_000,
            s: "SOLUSDT_260626",
            c: "210",
            P: "9",
            q: "1000000",
          },
        ],
      }),
    });

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        stream: "!markPrice@arr@1s",
        data: [
          {
            e: "markPriceUpdate",
            E: 1_700_000_001_050,
            s: "SOLUSDT",
            p: "205.6",
            i: "205.4",
            r: "0.0009",
            T: 1_700_028_800_000,
          },
        ],
      }),
    });

    await done;
    expect(sockets[0]!.closed).toBe(true);
    expect(collected.length).toBeGreaterThanOrEqual(1);
    const last = collected[collected.length - 1]!;
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({
      instrumentId: "BINANCE:SOL-USDT-PERP",
      lastPrice: "205.5",
      markPrice: "205.6",
      fundingRate: "0.0009",
      priceChangePct24h: "8.2",
      quoteVolume24h: "350000000",
    });
  });

  it("normalizes OKX SWAP batch tickers, open-interest, and mark-price using decimal math", async () => {
    const feed = new CcxtOkxFeed({
      now: () => 1_700_000_002_000,
      fetchFn: async (url) => {
        if (url.includes("/api/v5/market/tickers?instType=SWAP")) {
          return makeResponse({
            code: "0",
            data: [
              {
                instId: "ETH-USDT-SWAP",
                last: "3300",
                open24h: "3000",
                volCcy24h: "50000",
                ts: "1700000001900",
              },
              {
                instId: "BTC-USD-SWAP",
                last: "95000",
                open24h: "94000",
                volCcy24h: "100",
                ts: "1700000001900",
              },
            ],
          });
        }
        if (url.includes("/api/v5/public/open-interest?instType=SWAP")) {
          return makeResponse({
            code: "0",
            data: [
              {
                instId: "ETH-USDT-SWAP",
                oiCcy: "120000",
                oiUsd: "396000000",
              },
            ],
          });
        }
        if (url.includes("/api/v5/public/mark-price?instType=SWAP")) {
          return makeResponse({
            code: "0",
            data: [{ instId: "ETH-USDT-SWAP", markPx: "3301.5" }],
          });
        }
        return makeResponse({ code: "0", data: [] });
      },
    });
    cleanups.push(() => feed.close());

    const snaps = await feed.fetchMarketTickerSnapshots("okx");
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({
      instrumentId: "OKX:ETH-USDT-PERP",
      venue: "okx",
      symbol: "ETH/USDT:USDT",
      lastPrice: "3300",
      markPrice: "3301.5",
      priceChangePct24h: "10",
      quoteVolume24h: "165000000",
      openInterest: "120000",
      openInterestValue: "396000000",
    });
  });

  it("preserves each instrument's last delta while the ticker subscriber is paused", async () => {
    const ts = 1_700_000_000_000;
    const ticker = (base: string, price: string): MarketTickerSnapshot => ({
      instrumentId: `BINANCE:${base}-USDT-PERP`,
      venue: "binance",
      symbol: `${base}/USDT:USDT`,
      contractType: "perpetual",
      lastPrice: assertDecimalStr(price),
      priceChangePct24h: assertDecimalStr("1"),
      quoteVolume24h: assertDecimalStr("100000"),
      tsEvent: ts,
      tsAvailable: ts,
    });
    const resume = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    class DeltaFeed extends FixtureMarketFeed {
      override async *streamMarketTickers() {
        yield [ticker("BTC", "90000"), ticker("ETH", "3000")];
        await resume.promise;
        yield [ticker("BTC", "90001")];
        yield [ticker("ETH", "3001")];
        yield [ticker("BTC", "90002")]; // correction with the same timestamp
        sent.resolve();
      }
    }
    const df = new TalariaDataFoundation({ dataDir: makeTempDir(), feed: new DeltaFeed(), now: () => ts });
    cleanups.push(() => df.close());
    const iterator = df.subscribeMarketTickers(["binance"])[Symbol.asyncIterator]();
    try {
      expect((await iterator.next()).value).toHaveLength(2);
      resume.resolve();
      await sent.promise;
      expect((await iterator.next()).value).toEqual([ticker("BTC", "90002"), ticker("ETH", "3001")]);
    } finally {
      resume.resolve();
      await iterator.return?.();
    }
  });

  it("keeps L0 tickers strictly in memory without touching Archived Dataset or Viewing Cache", async () => {
    const dir = makeTempDir();
    const feed = new FixtureMarketFeed({
      marketTickers: [
        {
          instrumentId: "BINANCE:PEPE-USDT-PERP",
          venue: "binance",
          symbol: "PEPE/USDT:USDT",
          contractType: "perpetual",
          lastPrice: assertDecimalStr("0.000012"),
          priceChangePct24h: assertDecimalStr("18.5"),
          quoteVolume24h: assertDecimalStr("85000000"),
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_000_000,
        },
      ],
    });
    const df = new TalariaDataFoundation({
      dataDir: dir,
      feed,
      now: () => 1_700_000_000_000,
    });
    cleanups.push(() => df.close());

    const ac = new AbortController();
    let firstBatch: readonly MarketTickerSnapshot[] = [];
    let inLoopCount = 0;
    for await (const batch of df.subscribeMarketTickers(["binance"], ac.signal)) {
      firstBatch = batch;
      inLoopCount = df.getLatestMarketTickers("binance").length;
      ac.abort();
      break;
    }

    expect(firstBatch).toHaveLength(1);
    expect(inLoopCount).toBe(1);
    expect(df.getLatestMarketTickers("binance")).toHaveLength(0);
    expect(df.isArchivedInstrument("BINANCE:PEPE-USDT-PERP")).toBe(false);
    expect(df.getViewingCacheStats().barCount).toBe(0);
    expect(df.getViewingCacheStats().derivativeCount).toBe(0);
  });
});
