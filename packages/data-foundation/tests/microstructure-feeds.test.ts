/**
 * Spec tests for OKX & Binance liquidation/orderbook feeds, MultiVenue routing,
 * and TalariaDataFoundation supervised microstructure streams & coverage.
 * Provenance: liquidations-and-orderbook-summary Ticket 02, spec.md, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type FeedStreamStatus,
  type Instrument,
  type LiquidationRecord,
  type MarketTickEvent,
  type OrderBookSummaryRecord,
} from "@talaria/types";
import {
  CcxtBinanceUsdmFeed,
  CcxtOkxFeed,
  FixtureMarketFeed,
  MultiVenueMarketFeed,
  TalariaDataFoundation,
  type BinanceFetchLike,
  type CcxtWsLike,
  type MarketFeed,
  type OkxFetchLike,
  type WebSocketLike,
} from "../src/index.js";

function jsonResponse(payload: unknown): Awaited<ReturnType<OkxFetchLike>> {
  return {
    ok: true,
    status: 200,
    async json() {
      return payload;
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-micro-feeds-"));
  tempDirs.push(dir);
  return dir;
}

const OKX_BTC_PERP: Instrument = {
  instrumentId: "OKX:BTC-USDT-PERP",
  venue: "okx",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.0001"),
  priceScale: 1,
  qtyScale: 4,
  contractSize: assertDecimalStr("0.01"),
  fundingIntervalHours: 8,
  active: true,
};

const OKX_BTC_SPOT: Instrument = {
  instrumentId: "OKX:BTC-USDT-SPOT",
  venue: "okx",
  symbol: "BTC/USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "spot",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.00001"),
  priceScale: 1,
  qtyScale: 5,
  active: true,
};

const BINANCE_BTC_PERP: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  venue: "binance",
  symbol: "BTC/USDT:USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "perpetual",
  priceTick: assertDecimalStr("0.1"),
  qtyStep: assertDecimalStr("0.001"),
  priceScale: 1,
  qtyScale: 3,
  active: true,
};

const BINANCE_BTC_SPOT: Instrument = {
  instrumentId: "BINANCE:BTC-USDT-SPOT",
  venue: "binance",
  symbol: "BTC/USDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  contractType: "spot",
  priceTick: assertDecimalStr("0.01"),
  qtyStep: assertDecimalStr("0.00001"),
  priceScale: 2,
  qtyScale: 5,
  active: true,
};

function makeLiq(
  instrumentId: string,
  tsEvent: number,
  tsAvailable: number,
  overrides: Partial<LiquidationRecord> = {},
): LiquidationRecord {
  return {
    instrumentId,
    tsEvent,
    tsAvailable,
    side: "long",
    price: assertDecimalStr("90000"),
    qty: assertDecimalStr("1"),
    notional: assertDecimalStr("90000"),
    source: "ws",
    ...overrides,
  };
}

function makeOb(
  instrumentId: string,
  tsEvent: number,
  tsAvailable: number,
  spreadBps = "0.5",
): OrderBookSummaryRecord {
  return {
    instrumentId,
    tsEvent,
    tsAvailable,
    bestBid: assertDecimalStr("90000"),
    bestAsk: assertDecimalStr("90004.5"),
    spreadBps: assertDecimalStr(spreadBps),
    bidDepth05Pct: assertDecimalStr("100000"),
    askDepth05Pct: assertDecimalStr("100000"),
    obi05Pct: assertDecimalStr("0"),
    bidDepth20Pct: assertDecimalStr("500000"),
    askDepth20Pct: assertDecimalStr("500000"),
    obi20Pct: assertDecimalStr("0"),
    wallBandPct: assertDecimalStr("0.05"),
    bidWallPrice: assertDecimalStr("89900"),
    bidWallNotional: assertDecimalStr("200000"),
    askWallPrice: assertDecimalStr("90100"),
    askWallNotional: assertDecimalStr("200000"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Microstructure MarketFeed, FixtureMarketFeed & MultiVenue routing (Ticket 02)", () => {
  it("FixtureMarketFeed serves historical and pushed liquidations & orderbook summaries and closes cleanly on complete()", async () => {
    const t0 = 1_700_000_000_000;
    const histLiq = makeLiq(OKX_BTC_PERP.instrumentId, t0, t0 + 100, { eventId: "hist-1" });
    const histOb = makeOb(OKX_BTC_PERP.instrumentId, t0, t0 + 50, "0.4");
    const liveLiq = makeLiq(OKX_BTC_PERP.instrumentId, t0 + 5_000, t0 + 5_050, {
      eventId: "live-1",
    });
    const liveOb = makeOb(OKX_BTC_PERP.instrumentId, t0 + 5_000, t0 + 5_050, "0.8");

    const feed = new FixtureMarketFeed({
      liquidations: [histLiq],
      orderBookSummaries: [histOb],
    });

    expect(await feed.fetchRecentLiquidations(OKX_BTC_PERP)).toEqual([histLiq]);
    expect(await feed.fetchOrderBookSummary(OKX_BTC_PERP)).toEqual(histOb);
    expect(await feed.fetchOrderBookSummary(BINANCE_BTC_PERP)).toBeNull();

    const streamedLiqs: LiquidationRecord[] = [];
    const streamedObs: OrderBookSummaryRecord[] = [];

    const liqPromise = (async () => {
      for await (const rec of feed.streamLiquidations(OKX_BTC_PERP)) {
        streamedLiqs.push(rec);
      }
    })();
    const obPromise = (async () => {
      for await (const rec of feed.streamOrderBookSummaries(OKX_BTC_PERP)) {
        streamedObs.push(rec);
      }
    })();

    await Promise.resolve();
    feed.pushLiquidation(makeLiq(BINANCE_BTC_PERP.instrumentId, t0 + 1_000, t0 + 1_010)); // wrong instrument
    feed.pushLiquidation(liveLiq);
    feed.pushOrderBookSummary(makeOb(BINANCE_BTC_PERP.instrumentId, t0 + 1_000, t0 + 1_010));
    feed.pushOrderBookSummary(liveOb);
    feed.complete();

    await Promise.all([liqPromise, obPromise]);
    expect(streamedLiqs).toEqual([liveLiq]);
    expect(streamedObs).toEqual([liveOb]);
  });

  it("MultiVenueMarketFeed routes liquidation and orderbook operations strictly by instrument.venue", async () => {
    const t0 = 1_700_000_000_000;
    const okxLiq = makeLiq(OKX_BTC_PERP.instrumentId, t0, t0 + 10, { eventId: "okx-1" });
    const binLiq = makeLiq(BINANCE_BTC_PERP.instrumentId, t0, t0 + 10, { eventId: "bin-1" });
    const okxOb = makeOb(OKX_BTC_PERP.instrumentId, t0, t0 + 10, "0.2");
    const binOb = makeOb(BINANCE_BTC_PERP.instrumentId, t0, t0 + 10, "0.9");

    const okxStub: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async fetchRecentLiquidations(inst) {
        expect(inst.venue).toBe("okx");
        return [okxLiq];
      },
      async fetchOrderBookSummary(inst) {
        expect(inst.venue).toBe("okx");
        return okxOb;
      },
      async *streamLiquidations(inst) {
        expect(inst.venue).toBe("okx");
        yield okxLiq;
      },
      async *streamOrderBookSummaries(inst) {
        expect(inst.venue).toBe("okx");
        yield okxOb;
      },
    };

    const binanceStub: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async fetchRecentLiquidations(inst) {
        expect(inst.venue).toBe("binance");
        return [binLiq];
      },
      async fetchOrderBookSummary(inst) {
        expect(inst.venue).toBe("binance");
        return binOb;
      },
      async *streamLiquidations(inst) {
        expect(inst.venue).toBe("binance");
        yield binLiq;
      },
      async *streamOrderBookSummaries(inst) {
        expect(inst.venue).toBe("binance");
        yield binOb;
      },
    };

    const multi = new MultiVenueMarketFeed({ okx: okxStub, binance: binanceStub });
    expect(await multi.fetchRecentLiquidations(OKX_BTC_PERP)).toEqual([okxLiq]);
    expect(await multi.fetchRecentLiquidations(BINANCE_BTC_PERP)).toEqual([binLiq]);
    expect(await multi.fetchOrderBookSummary(OKX_BTC_PERP)).toEqual(okxOb);
    expect(await multi.fetchOrderBookSummary(BINANCE_BTC_PERP)).toEqual(binOb);

    const okxStreamed: LiquidationRecord[] = [];
    for await (const r of multi.streamLiquidations(OKX_BTC_PERP)) okxStreamed.push(r);
    expect(okxStreamed).toEqual([okxLiq]);

    const binStreamed: OrderBookSummaryRecord[] = [];
    for await (const r of multi.streamOrderBookSummaries(BINANCE_BTC_PERP)) binStreamed.push(r);
    expect(binStreamed).toEqual([binOb]);
  });
});

describe("CcxtOkxFeed liquidations & orderbook summaries (Ticket 02)", () => {
  it("fetches recent OKX SWAP liquidations with contractSize normalization and ignores spot", async () => {
    const t0 = 1_700_000_000_000;
    const seenUrls: string[] = [];
    const mockFetch: OkxFetchLike = async (url) => {
      seenUrls.push(url);
      return jsonResponse({
        code: "0",
        data: [
          {
            instId: "BTC-USDT-SWAP",
            uly: "BTC-USDT",
            details: [
              {
                bkPx: "90000.14", // aligns to 90000.1
                sz: "250", // 250 * 0.01 = 2.5 BTC
                side: "sell",
                posSide: "long",
                ts: String(t0 + 1_000),
              },
              {
                bkPx: "90100.00",
                sz: "100", // 100 * 0.01 = 1 BTC
                side: "buy",
                posSide: "short",
                ts: String(t0 + 2_000),
              },
              {
                bkPx: "90200.00",
                sz: "50",
                side: "sell",
                ts: String(t0 + 5_000), // outside untilTs
              },
            ],
          },
          {
            instId: "BTC-USD-SWAP", // different instId -> filtered out
            uly: "BTC-USDT",
            details: [
              {
                bkPx: "89900",
                sz: "10",
                side: "sell",
                posSide: "long",
                ts: String(t0 + 1_500),
              },
            ],
          },
        ],
      });
    };

    const feed = new CcxtOkxFeed({ fetchFn: mockFetch, now: () => t0 + 3_000 });
    expect(await feed.fetchRecentLiquidations(OKX_BTC_SPOT)).toEqual([]);

    const liqs = await feed.fetchRecentLiquidations(OKX_BTC_PERP, {
      sinceTs: t0,
      untilTs: t0 + 3_000,
    });
    expect(seenUrls[0]).toContain("/api/v5/public/liquidation-orders?instType=SWAP&uly=BTC-USDT&state=filled");
    expect(liqs).toHaveLength(2);
    expect(liqs[0]).toMatchObject({
      instrumentId: "OKX:BTC-USDT-PERP",
      tsEvent: t0 + 1_000,
      tsAvailable: t0 + 3_000,
      side: "long",
      price: "90000.1",
      qty: "2.5",
      notional: "225000.25",
      source: "rest",
    });
    expect(liqs[0]?.eventId).toBeTruthy();
    expect(liqs[1]).toMatchObject({
      side: "short",
      price: "90100",
      qty: "1",
      notional: "90100",
      source: "rest",
    });
  });

  it("streams OKX liquidations via WS with contractSize normalization and REST polling fallback with dedup", async () => {
    const t0 = 1_700_000_000_000;

    // 1. WS watchLiquidations path
    let wsCall = 0;
    const wsMock: CcxtWsLike = {
      async watchOHLCV() {
        return [];
      },
      async watchLiquidations() {
        wsCall += 1;
        if (wsCall === 1) {
          return [
            {
              id: "okx-ws-1",
              timestamp: t0 + 100,
              posSide: "short",
              price: "90500",
              amount: "150", // 150 * 0.01 = 1.5 BTC
            },
          ];
        }
        return [
          {
            id: "okx-ws-1", // duplicate -> skipped
            timestamp: t0 + 100,
            posSide: "short",
            price: "90500",
            amount: "150",
          },
          {
            id: "okx-ws-2",
            timestamp: t0 + 200,
            side: "sell",
            price: "90400",
            qty: "50", // 50 * 0.01 = 0.5 BTC
          },
        ];
      },
    };
    const wsFeed = new CcxtOkxFeed({ wsClient: wsMock, now: () => t0 + 500 });
    const wsAc = new AbortController();
    const wsEvents: LiquidationRecord[] = [];
    for await (const ev of wsFeed.streamLiquidations(OKX_BTC_PERP, wsAc.signal)) {
      wsEvents.push(ev);
      if (wsEvents.length >= 2) wsAc.abort();
    }
    expect(wsEvents.map((e) => [e.eventId, e.side, e.qty, e.notional, e.source])).toEqual([
      ["okx-ws-1", "short", "1.5", "135750", "ws"],
      ["okx-ws-2", "long", "0.5", "45200", "ws"],
    ]);

    // 2. REST poll fallback with bounded dedup
    let pollCount = 0;
    const restPollFeed = new CcxtOkxFeed({
      liqPollIntervalMs: 5,
      now: () => t0 + 1_000,
      fetchFn: async () => {
        pollCount += 1;
        return jsonResponse({
          code: "0",
          data: [
            {
              instId: "BTC-USDT-SWAP",
              details: [
                {
                  bkPx: "90000",
                  sz: "100",
                  posSide: "long",
                  ts: String(t0 + 100),
                },
                ...(pollCount >= 2
                  ? [
                      {
                        bkPx: "90100",
                        sz: "200",
                        posSide: "short",
                        ts: String(t0 + 200),
                      },
                    ]
                  : []),
              ],
            },
          ],
        });
      },
    });
    const pollAc = new AbortController();
    const pollEvents: LiquidationRecord[] = [];
    for await (const ev of restPollFeed.streamLiquidations(OKX_BTC_PERP, pollAc.signal)) {
      pollEvents.push(ev);
      if (pollEvents.length >= 2) pollAc.abort();
    }
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(pollEvents.map((e) => [e.price, e.qty, e.source])).toEqual([
      ["90000", "1", "rest"],
      ["90100", "2", "rest"],
    ]);
  });

  it("fetches and streams OKX L2 orderbook summaries with contractSize conversion", async () => {
    const t0 = 1_700_000_000_000;
    const seenUrls: string[] = [];
    const restFeed = new CcxtOkxFeed({
      now: () => t0 + 25,
      orderBookSampleIntervalMs: 5,
      fetchFn: async (url) => {
        seenUrls.push(url);
        return jsonResponse({
          code: "0",
          data: [
            {
              ts: String(t0),
              bids: [
                ["9999", "100"], // 1 BTC
                ["9900", "300"], // 3 BTC
              ],
              asks: [
                ["10001", "200"], // 2 BTC
                ["10100", "400"], // 4 BTC
              ],
            },
          ],
        });
      },
    });

    const snap = await restFeed.fetchOrderBookSummary(OKX_BTC_PERP);
    expect(seenUrls[0]).toContain("/api/v5/market/books?instId=BTC-USDT-SWAP&sz=400");
    expect(snap?.bestBid).toBe("9999");
    expect(snap?.bestAsk).toBe("10001");
    expect(snap?.bidWallPrice).toBe("9900");
    expect(snap?.bidWallNotional).toBe("29700");
    expect(snap?.askWallPrice).toBe("10100");
    expect(snap?.askWallNotional).toBe("40400");

    // WS watchOrderBook path
    const wsFeed = new CcxtOkxFeed({
      orderBookSampleIntervalMs: 5,
      now: () => t0 + 50,
      wsClient: {
        async watchOHLCV() {
          return [];
        },
        async watchOrderBook(symbol, limit) {
          expect(symbol).toBe("BTC/USDT:USDT");
          expect(limit).toBe(400);
          return {
            timestamp: t0 + 10,
            bids: [["10000", "100"]],
            asks: [["10002", "200"]],
          };
        },
      },
    });
    const ac = new AbortController();
    const streamed: OrderBookSummaryRecord[] = [];
    for await (const ob of wsFeed.streamOrderBookSummaries(OKX_BTC_PERP, ac.signal)) {
      streamed.push(ob);
      ac.abort();
    }
    expect(streamed).toHaveLength(1);
    expect(streamed[0]?.bidDepth05Pct).toBe("10000");
    expect(streamed[0]?.askDepth05Pct).toBe("20004");
  });
});

describe("CcxtBinanceUsdmFeed liquidations & orderbook summaries (Ticket 02)", () => {
  it("returns [] for fetchRecentLiquidations and streams @forceOrder WebSocket with AbortSignal cleanup", async () => {
    const t0 = 1_700_000_000_000;
    let connectedUrl = "";
    let closedCount = 0;
    const listeners = new Map<string, Set<(event: unknown) => void>>();

    const mockWsFactory = (url: string): WebSocketLike => {
      connectedUrl = url;
      return {
        addEventListener(type, fn) {
          const set = listeners.get(type) ?? new Set();
          set.add(fn);
          listeners.set(type, set);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        close() {
          closedCount += 1;
        },
      };
    };

    const feed = new CcxtBinanceUsdmFeed({
      forceOrderWsFactory: mockWsFactory,
      now: () => t0 + 500,
    });

    expect(await feed.fetchRecentLiquidations(BINANCE_BTC_PERP)).toEqual([]);

    // Spot must yield nothing and not open socket
    const spotEvents: LiquidationRecord[] = [];
    for await (const ev of feed.streamLiquidations(BINANCE_BTC_SPOT)) {
      spotEvents.push(ev);
    }
    expect(spotEvents).toEqual([]);
    expect(connectedUrl).toBe("");

    const ac = new AbortController();
    const collected: LiquidationRecord[] = [];
    const iterPromise = (async () => {
      for await (const ev of feed.streamLiquidations(BINANCE_BTC_PERP, ac.signal)) {
        collected.push(ev);
        if (collected.length >= 2) {
          ac.abort();
        }
      }
    })();

    // Yield microtask so streamLiquidations subscribes listeners
    await Promise.resolve();
    expect(connectedUrl).toBe("wss://fstream.binance.com/market/ws/btcusdt@forceOrder");

    const emitMsg = (payload: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ data: JSON.stringify(payload) });
      }
    };
    emitMsg({
      e: "forceOrder",
      E: t0 + 100,
      o: { s: "BTCUSDT", S: "SELL", p: "90000", ap: "89950.24", q: "1.5", z: "1.2", T: t0 + 90 },
    });
    emitMsg({
      e: "forceOrder",
      E: t0 + 200,
      o: { s: "BTCUSDT", S: "BUY", p: "90100.5", q: "0.5" },
    });

    await iterPromise;
    expect(closedCount).toBe(1);
    expect(collected).toEqual([
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: t0 + 90,
        tsAvailable: t0 + 500,
        side: "long",
        price: "89950.2",
        qty: "1.2",
        notional: "107940.24",
        source: "ws",
      },
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        tsEvent: t0 + 200,
        tsAvailable: t0 + 500,
        side: "short",
        price: "90100.5",
        qty: "0.5",
        notional: "45050.25",
        source: "ws",
      },
    ]);
  });

  it("uses native @forceOrder WS and fires onConnected even when wsClient was lazily initialized", async () => {
    const t0 = 1_700_000_000_000;
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const watchLiquidationsSpy = vi.fn(async () => []);
    const onConnectedSpy = vi.fn();

    const feed = new CcxtBinanceUsdmFeed({
      now: () => t0 + 500,
    });
    // Simulate another stream having lazily initialized this.wsClient via getWs()
    (feed as unknown as { wsClient: unknown }).wsClient = {
      watchLiquidations: watchLiquidationsSpy,
    };

    const openSpy = vi
      .spyOn(
        feed as unknown as { openForceOrderWebSocket: (url: string) => WebSocketLike },
        "openForceOrderWebSocket",
      )
      .mockImplementation(() => ({
        addEventListener(type, fn) {
          const set = listeners.get(type) ?? new Set();
          set.add(fn);
          listeners.set(type, set);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        close() {},
      }));

    const ac = new AbortController();
    const collected: LiquidationRecord[] = [];
    const iterPromise = (async () => {
      for await (const ev of feed.streamLiquidations(BINANCE_BTC_PERP, ac.signal, {
        onConnected: onConnectedSpy,
      })) {
        collected.push(ev);
        ac.abort();
      }
    })();

    await Promise.resolve();
    expect(watchLiquidationsSpy).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledWith(
      "wss://fstream.binance.com/market/ws/btcusdt@forceOrder",
    );

    for (const fn of listeners.get("open") ?? []) {
      fn({});
    }
    expect(onConnectedSpy).toHaveBeenCalledTimes(1);

    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          e: "forceOrder",
          E: t0 + 100,
          o: { s: "BTCUSDT", S: "SELL", p: "90000", ap: "89950", q: "1", z: "1", T: t0 + 90 },
        }),
      });
    }

    await iterPromise;
    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      side: "long",
      price: "89950",
      qty: "1",
      source: "ws",
    });

    await feed.close();
  });

  it("supports Binance wsClient.watchLiquidations and REST/WS orderbook summaries without contractSize scaling", async () => {
    const t0 = 1_700_000_000_000;
    const seenUrls: string[] = [];
    const mockFetch: BinanceFetchLike = async (url) => {
      seenUrls.push(url);
      return jsonResponse({
        lastUpdateId: 123,
        bids: [["9999", "2"]],
        asks: [["10001", "3"]],
      });
    };

    const wsFeed = new CcxtBinanceUsdmFeed({
      fetchFn: mockFetch,
      orderBookSampleIntervalMs: 5,
      now: () => t0 + 100,
      wsClient: {
        async watchOHLCV() {
          return [];
        },
        async watchLiquidations() {
          return [
            { id: "bin-ws-1", timestamp: t0 + 10, side: "sell", price: "90000", amount: "2" },
          ];
        },
        async watchOrderBook(symbol, limit) {
          expect(symbol).toBe("BTC/USDT:USDT");
          expect(limit).toBe(500);
          return {
            timestamp: t0 + 20,
            bids: [["10000", "1.5"]],
            asks: [["10002", "2.5"]],
          };
        },
      },
    });

    const perpOb = await wsFeed.fetchOrderBookSummary(BINANCE_BTC_PERP);
    const spotOb = await wsFeed.fetchOrderBookSummary(BINANCE_BTC_SPOT);
    expect(seenUrls[0]).toBe("https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=500");
    expect(seenUrls[1]).toBe("https://api.binance.com/api/v3/depth?symbol=BTCUSDT&limit=500");
    expect(perpOb?.bidDepth05Pct).toBe("19998");
    expect(perpOb?.askDepth05Pct).toBe("30003");
    expect(spotOb?.instrumentId).toBe("BINANCE:BTC-USDT-SPOT");

    const liqAc = new AbortController();
    const wsLiqs: LiquidationRecord[] = [];
    for await (const rec of wsFeed.streamLiquidations(BINANCE_BTC_PERP, liqAc.signal)) {
      wsLiqs.push(rec);
      liqAc.abort();
    }
    expect(wsLiqs[0]).toMatchObject({
      side: "long",
      qty: "2",
      notional: "180000",
      source: "ws",
      eventId: "bin-ws-1",
    });

    const obAc = new AbortController();
    const wsObs: OrderBookSummaryRecord[] = [];
    for await (const ob of wsFeed.streamOrderBookSummaries(BINANCE_BTC_PERP, obAc.signal)) {
      wsObs.push(ob);
      obAc.abort();
    }
    expect(wsObs[0]?.bidDepth05Pct).toBe("15000");
    expect(wsObs[0]?.askDepth05Pct).toBe("25005");
  });
});

describe("TalariaDataFoundation supervised microstructure streams, backfill & coverage (Ticket 02)", () => {
  it("seeds, deduplicates, persists, and reconnects subscribeLiquidations under FeedSupervisor", async () => {
    const dataDir = makeTempDir();
    // 1_700_000_040_000 -> minute bucket 28333334; + 10_000 stays in same minute
    const t0 = 1_700_000_040_000;
    const seedLiq = makeLiq(OKX_BTC_PERP.instrumentId, t0, t0 + 100, {
      source: "rest",
      eventId: "liq-seed-1",
    });
    const liveLiq1 = makeLiq(OKX_BTC_PERP.instrumentId, t0 + 2_000, t0 + 2_050, {
      source: "ws",
      eventId: "liq-live-1",
    });
    const liveLiq2 = makeLiq(OKX_BTC_PERP.instrumentId, t0 + 5_000, t0 + 5_050, {
      source: "ws",
      eventId: "liq-live-2",
    });

    let streamCalls = 0;
    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async fetchRecentLiquidations() {
        return [seedLiq];
      },
      async *streamLiquidations() {
        streamCalls += 1;
        if (streamCalls === 1) {
          yield seedLiq; // overlap with seed -> must deduplicate
          yield liveLiq1;
          throw new Error("Simulated OKX WS drop");
        }
        yield liveLiq1; // overlap across reconnect -> must deduplicate
        yield liveLiq2;
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 15,
      now: () => t0 + 10_000,
      initialInstruments: [OKX_BTC_PERP, OKX_BTC_SPOT],
    });

    // Spot returns empty immediately
    const spotOut: LiquidationRecord[] = [];
    for await (const rec of foundation.subscribeLiquidations(OKX_BTC_SPOT.instrumentId)) {
      spotOut.push(rec);
    }
    expect(spotOut).toEqual([]);

    const statuses: FeedStreamStatus[] = [];
    foundation.onFeedStatus((s) => statuses.push(s));

    const yielded: LiquidationRecord[] = [];
    for await (const rec of foundation.subscribeLiquidations(OKX_BTC_PERP.instrumentId)) {
      yielded.push(rec);
      if (yielded.length >= 2) {
        break;
      }
    }

    expect(streamCalls).toBe(2);
    expect(yielded.map((r) => r.eventId)).toEqual(["liq-live-1", "liq-live-2"]);
    expect(foundation.getRecentLiquidations(OKX_BTC_PERP.instrumentId).map((r) => r.eventId)).toEqual([
      "liq-seed-1",
      "liq-live-1",
      "liq-live-2",
    ]);
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(foundation.getViewingCacheStats().liquidationCount).toBe(3);
    expect(statuses.some((s) => s.streamKey === `liq:${OKX_BTC_PERP.instrumentId}` && s.mode === "RECONNECTING")).toBe(true);
    expect(statuses.some((s) => s.streamKey === `liq:${OKX_BTC_PERP.instrumentId}` && s.mode === "LIVE")).toBe(true);

    await foundation.close();
  });

  it("seeds subscribeOrderBookSummaries, broadcasts all ticks in memory, throttles DB persistence to 1m UTC, and reconnects", async () => {
    const dataDir = makeTempDir();
    // 1_700_000_040_000 is at :00s of minute 28333334 (1_700_000_040_000 / 60_000 = 28333334.0)
    const min0 = 1_700_000_040_000;
    const seedOb = makeOb(BINANCE_BTC_PERP.instrumentId, min0, min0 + 20, "0.2");
    const tickSameMin1 = makeOb(BINANCE_BTC_PERP.instrumentId, min0 + 1_000, min0 + 1_020, "0.4");
    const tickSameMin2 = makeOb(BINANCE_BTC_PERP.instrumentId, min0 + 2_000, min0 + 2_020, "0.6");
    const tickNextMin = makeOb(BINANCE_BTC_PERP.instrumentId, min0 + 60_000, min0 + 60_020, "0.8");

    let streamCalls = 0;
    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async fetchOrderBookSummary() {
        return seedOb;
      },
      async *streamOrderBookSummaries() {
        streamCalls += 1;
        if (streamCalls === 1) {
          yield tickSameMin1;
          yield tickSameMin2;
          throw new Error("Simulated Binance OB drop");
        }
        yield tickNextMin;
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 15,
      now: () => min0 + 65_000,
      initialInstruments: [BINANCE_BTC_PERP],
    });

    const broadcastSpreads: string[] = [];
    foundation.onOrderBookSummaryTick((rec) => broadcastSpreads.push(rec.spreadBps));

    const statuses: FeedStreamStatus[] = [];
    foundation.onFeedStatus((s) => statuses.push(s));

    const yielded: OrderBookSummaryRecord[] = [];
    for await (const rec of foundation.subscribeOrderBookSummaries(BINANCE_BTC_PERP.instrumentId)) {
      yielded.push(rec);
      if (yielded.length >= 3) {
        break;
      }
    }

    expect(streamCalls).toBe(2);
    expect(yielded.map((r) => r.spreadBps)).toEqual(["0.4", "0.6", "0.8"]);
    // seed + 3 live ticks = 4 memory broadcasts
    expect(broadcastSpreads).toEqual(["0.2", "0.4", "0.6", "0.8"]);
    expect(foundation.getLatestOrderBookSummary(BINANCE_BTC_PERP.instrumentId)?.spreadBps).toBe("0.8");
    // Only 2 rows persisted in Viewing Cache: min0 bucket (from seed) + min0+60_000 bucket
    expect(foundation.getHotStats().totalHotCount).toBe(0);
    expect(foundation.getViewingCacheStats().orderBookSummaryCount).toBe(2);
    expect(statuses.some((s) => s.streamKey === `ob:${BINANCE_BTC_PERP.instrumentId}` && s.mode === "RECONNECTING")).toBe(true);

    await foundation.close();
  });

  it("non-fatally backfills microstructure data on perpetuals and merges hot+cold bounds with explicit venue notes", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_700_000_040_000;
    const okxLiq1 = makeLiq(OKX_BTC_PERP.instrumentId, t0, t0 + 50, { eventId: "bf-1" });
    const okxLiq2 = makeLiq(OKX_BTC_PERP.instrumentId, t0 + 120_000, t0 + 120_050, {
      eventId: "hot-2",
    });
    const okxOb1 = makeOb(OKX_BTC_PERP.instrumentId, t0, t0 + 50, "0.3");
    const okxOb2 = makeOb(OKX_BTC_PERP.instrumentId, t0 + 120_000, t0 + 120_050, "0.7");

    const mockFeed: MarketFeed = {
      async fetchHistoricalBars() {
        return [];
      },
      async fetchHistoricalDerivatives() {
        return [];
      },
      async *streamBars() {},
      async fetchRecentLiquidations(inst) {
        if (inst.instrumentId === BINANCE_BTC_PERP.instrumentId) {
          throw new Error("Simulated transient error");
        }
        return [okxLiq1];
      },
      async fetchOrderBookSummary(inst) {
        if (inst.instrumentId === BINANCE_BTC_PERP.instrumentId) {
          throw new Error("Simulated OB error");
        }
        return okxOb1;
      },
    };

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: mockFeed,
      now: () => t0 + 200_000,
      initialInstruments: [OKX_BTC_PERP, BINANCE_BTC_PERP],
    });

    await foundation.backfill({
      instrumentId: OKX_BTC_PERP.instrumentId,
      timeframe: "1m",
      includeDerivatives: true,
    });
    // Non-fatal failure on Binance backfill must not throw
    await expect(
      foundation.backfill({
        instrumentId: BINANCE_BTC_PERP.instrumentId,
        timeframe: "1m",
        includeDerivatives: true,
      }),
    ).resolves.toEqual({ barsIngested: 0, derivativesIngested: 0 });

    // Flush okxLiq1/okxOb1 to cold, then ingest newer hot records so coverage spans cold + hot
    await foundation.flushColdStore();
    await foundation.ingestLiquidation(okxLiq2);
    await foundation.ingestOrderBookSummary(okxOb2);

    const okxCov = foundation.getMicrostructureCoverage(OKX_BTC_PERP.instrumentId);
    expect(okxCov.earliestLiquidationTs).toBe(t0);
    expect(okxCov.latestLiquidationTs).toBe(t0 + 120_000);
    expect(okxCov.earliestOrderBookTs).toBe(t0);
    expect(okxCov.latestOrderBookTs).toBe(t0 + 120_000);
    expect(okxCov.liquidationNote).toContain("OKX");
    expect(okxCov.liquidationNote).toContain("REST");

    const binCov = foundation.getMicrostructureCoverage(BINANCE_BTC_PERP.instrumentId);
    expect(binCov.liquidationNote).toContain("forceOrder");
    expect(binCov.liquidationNote).toContain("no official historical backfill");

    await foundation.close();
  });

  it("deduplicates OKX REST backfill against ccxt.pro details[]/contracts WS events without native id", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_700_000_040_000;
    const feed = new CcxtOkxFeed({
      now: () => t0 + 5_000,
      fetchFn: async () =>
        jsonResponse({
          code: "0",
          data: [
            {
              instId: "BTC-USDT-SWAP",
              details: [{ bkPx: "90000", sz: "100", posSide: "long", side: "sell", ts: String(t0) }],
            },
          ],
        }),
      wsClient: {
        async watchOHLCV() {
          return [];
        },
        async watchLiquidations() {
          return [
            {
              // ccxt.pro shape with info.details containing two entries (including overlap with REST seed)
              timestamp: t0,
              price: 90000,
              contracts: 100,
              side: "sell",
              info: {
                instId: "BTC-USDT-SWAP",
                details: [
                  { bkPx: "90000", sz: "100", posSide: "long", side: "sell", ts: String(t0) },
                  { bkPx: "90100", sz: "200", posSide: "short", side: "buy", ts: String(t0 + 1_000) },
                ],
              },
            },
          ];
        },
      },
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      now: () => t0 + 5_000,
      initialInstruments: [OKX_BTC_PERP],
    });

    const yielded: LiquidationRecord[] = [];
    for await (const rec of foundation.subscribeLiquidations(OKX_BTC_PERP.instrumentId)) {
      yielded.push(rec);
      if (yielded.length >= 1) break;
    }

    // Only the second WS detail (90100, short) should yield; 90000 was already seeded via REST
    expect(yielded).toHaveLength(1);
    expect(yielded[0]?.price).toBe("90100");
    expect(yielded[0]?.qty).toBe("2");
    expect(yielded[0]?.side).toBe("short");
    expect(foundation.getRecentLiquidations(OKX_BTC_PERP.instrumentId)).toHaveLength(2);

    await foundation.close();
  });

  it("reconnects Binance @forceOrder on code 1000 close and closes active sockets on feed.close()", async () => {
    const dataDir = makeTempDir();
    const t0 = 1_700_000_040_000;
    let socketIndex = 0;
    let closedSockets = 0;
    const socketListeners: Array<Map<string, Set<(event: unknown) => void>>> = [];

    const feed = new CcxtBinanceUsdmFeed({
      now: () => t0 + 1_000,
      forceOrderWsFactory: () => {
        const listeners = new Map<string, Set<(event: unknown) => void>>();
        socketListeners.push(listeners);
        const idx = socketIndex++;
        queueMicrotask(() => {
          if (idx === 0) {
            for (const fn of listeners.get("close") ?? []) {
              fn({ code: 1000 }); // unexpected 24h rotation close while subscribed -> must reconnect
            }
          } else {
            for (const fn of listeners.get("message") ?? []) {
              fn({
                data: JSON.stringify({
                  e: "forceOrder",
                  E: t0 + 500,
                  o: { s: "BTCUSDT", S: "SELL", ap: "90000", z: "1", T: t0 + 500 },
                }),
              });
            }
          }
        });
        return {
          addEventListener(type, fn) {
            const set = listeners.get(type) ?? new Set();
            set.add(fn);
            listeners.set(type, set);
          },
          removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
          },
          close() {
            closedSockets += 1;
          },
        };
      },
    });

    const foundation = new TalariaDataFoundation({
      dataDir,
      feed,
      feedMode: "LIVE",
      initialBackoffMs: 5,
      maxBackoffMs: 10,
      now: () => t0 + 1_000,
      initialInstruments: [BINANCE_BTC_PERP],
    });

    const statuses: FeedStreamStatus[] = [];
    foundation.onFeedStatus((s) => statuses.push(s));

    const received: LiquidationRecord[] = [];
    for await (const rec of foundation.subscribeLiquidations(BINANCE_BTC_PERP.instrumentId)) {
      received.push(rec);
      break;
    }

    expect(socketIndex).toBe(2);
    expect(received).toHaveLength(1);
    expect(statuses.some((s) => s.mode === "RECONNECTING")).toBe(true);

    await foundation.close();
    expect(closedSockets).toBeGreaterThanOrEqual(2);
  });

  it("streams Binance perp & spot @kline_1m with takerBuyVolume, emits intra-bar taker updates, synthesizes missed closes, and persists via DataFoundation", async () => {
    const t0 = 1_700_000_040_000;
    const t1 = t0 + 60_000;
    const t2 = t1 + 60_000;
    const capturedUrls: string[] = [];
    const sockets: Array<{
      emitMessage: (payload: unknown) => void;
      closedCount: number;
    }> = [];

    const makeKlineWsFactory = () => (url: string): WebSocketLike => {
      capturedUrls.push(url);
      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const handle = {
        closedCount: 0,
        emitMessage(payload: unknown) {
          for (const fn of listeners.get("message") ?? []) {
            fn({ data: JSON.stringify(payload) });
          }
        },
      };
      sockets.push(handle);
      return {
        addEventListener(type, fn) {
          const set = listeners.get(type) ?? new Set();
          set.add(fn);
          listeners.set(type, set);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        close() {
          handle.closedCount += 1;
        },
      };
    };

    // 1. Perpetual @kline_1m stream behavior
    let nowTs = t0 + 1_000;
    const perpFeed = new CcxtBinanceUsdmFeed({
      now: () => nowTs,
      klineWsFactory: makeKlineWsFactory(),
    });

    const perpAc = new AbortController();
    const perpTicks: MarketTickEvent[] = [];
    const perpConsumer = (async () => {
      for await (const tick of perpFeed.streamBars(BINANCE_BTC_PERP, "1m", perpAc.signal)) {
        perpTicks.push(tick);
      }
    })();

    await new Promise((r) => setTimeout(r, 0));
    expect(capturedUrls[0]).toBe("wss://fstream.binance.com/market/ws/btcusdt@kline_1m");
    const perpSocket = sockets[0]!;

    // Open bar frame #1
    perpSocket.emitMessage({
      e: "kline",
      E: t0 + 5_000,
      s: "BTCUSDT",
      k: {
        t: t0,
        T: t0 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90000.0",
        c: "90010.0",
        h: "90020.0",
        l: "89990.0",
        v: "10.000",
        q: "900100.0",
        V: "4.000",
        Q: "360040.0",
        x: false,
      },
    });
    // Intra-bar update where ONLY takerBuyVolume (V/Q) changes
    nowTs += 1_000;
    perpSocket.emitMessage({
      e: "kline",
      E: t0 + 6_000,
      s: "BTCUSDT",
      k: {
        t: t0,
        T: t0 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90000.0",
        c: "90010.0",
        h: "90020.0",
        l: "89990.0",
        v: "10.000",
        q: "900100.0",
        V: "6.500",
        Q: "585065.0",
        x: false,
      },
    });
    // Explicit close (x: true)
    nowTs += 1_000;
    perpSocket.emitMessage({
      e: "kline",
      E: t0 + 60_000,
      s: "BTCUSDT",
      k: {
        t: t0,
        T: t0 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90000.0",
        c: "90015.0",
        h: "90020.0",
        l: "89990.0",
        v: "12.000",
        q: "1080180.0",
        V: "7.250",
        Q: "652608.75",
        x: true,
      },
    });
    // Stale frame for already-closed t0 -> ignored
    perpSocket.emitMessage({
      e: "kline",
      E: t0 + 60_100,
      s: "BTCUSDT",
      k: {
        t: t0,
        T: t0 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90000.0",
        c: "90015.0",
        h: "90020.0",
        l: "89990.0",
        v: "12.000",
        q: "1080180.0",
        V: "7.250",
        Q: "652608.75",
        x: true,
      },
    });
    // Open bar t1, followed by jump to t2 without explicit close -> synthesizes close for t1
    nowTs += 1_000;
    perpSocket.emitMessage({
      e: "kline",
      E: t1 + 5_000,
      s: "BTCUSDT",
      k: {
        t: t1,
        T: t1 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90015.0",
        c: "90025.0",
        h: "90030.0",
        l: "90010.0",
        v: "5.000",
        q: "450125.0",
        V: "3.000",
        Q: "270075.0",
        x: false,
      },
    });
    nowTs += 1_000;
    perpSocket.emitMessage({
      e: "kline",
      E: t2 + 1_000,
      s: "BTCUSDT",
      k: {
        t: t2,
        T: t2 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90025.0",
        c: "90030.0",
        h: "90035.0",
        l: "90020.0",
        v: "2.000",
        q: "180060.0",
        V: "1.100",
        Q: "99033.0",
        x: false,
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    perpAc.abort();
    await perpConsumer;
    await perpFeed.close();

    expect(perpSocket.closedCount).toBeGreaterThanOrEqual(1);
    expect(perpTicks).toHaveLength(6);
    expect(perpTicks[0]?.isBarClosed).toBe(false);
    expect(perpTicks[0]?.bar.takerBuyVolume).toBe("4");
    expect(perpTicks[1]?.isBarClosed).toBe(false);
    expect(perpTicks[1]?.bar.takerBuyVolume).toBe("6.5");
    expect(perpTicks[1]?.bar.takerBuyQuoteVolume).toBe("585065");
    expect(perpTicks[2]?.isBarClosed).toBe(true);
    expect(perpTicks[2]?.bar.tsEvent).toBe(t0);
    expect(perpTicks[2]?.bar.takerBuyVolume).toBe("7.25");
    // Synthesized close for t1 then open t2
    expect(perpTicks[3]?.isBarClosed).toBe(false);
    expect(perpTicks[3]?.bar.tsEvent).toBe(t1);
    expect(perpTicks[4]?.isBarClosed).toBe(true);
    expect(perpTicks[4]?.bar.tsEvent).toBe(t1);
    expect(perpTicks[4]?.bar.takerBuyVolume).toBe("3");
    expect(perpTicks[5]?.isBarClosed).toBe(false);
    expect(perpTicks[5]?.bar.tsEvent).toBe(t2);
    expect(perpTicks[5]?.bar.takerBuyVolume).toBe("1.1");

    // 2. Spot @kline_1m persisted end-to-end via DataFoundation.subscribeRealtime -> queryPit
    const dataDir = makeTempDir();
    const spotFeed = new CcxtBinanceUsdmFeed({
      now: () => t0 + 60_500,
      klineWsFactory: makeKlineWsFactory(),
    });
    const foundation = new TalariaDataFoundation({
      dataDir,
      feed: spotFeed,
      feedMode: "LIVE",
      now: () => t0 + 60_500,
      initialInstruments: [BINANCE_BTC_SPOT],
    });

    const spotReceived: MarketTickEvent[] = [];
    const spotConsumer = (async () => {
      for await (const tick of foundation.subscribeRealtime(BINANCE_BTC_SPOT.instrumentId, "1m")) {
        spotReceived.push(tick);
        if (tick.isBarClosed) {
          break;
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 10));
    expect(capturedUrls[1]).toBe("wss://stream.binance.com:9443/ws/btcusdt@kline_1m");
    const spotSocket = sockets[1]!;

    spotSocket.emitMessage({
      e: "kline",
      E: t0 + 60_000,
      s: "BTCUSDT",
      k: {
        t: t0,
        T: t0 + 59_999,
        s: "BTCUSDT",
        i: "1m",
        o: "90000.00",
        c: "90050.00",
        h: "90060.00",
        l: "89980.00",
        v: "8.50000",
        q: "765212.5",
        V: "5.12500",
        Q: "461378.125",
        x: true,
      },
    });

    await spotConsumer;
    expect(spotReceived).toHaveLength(1);
    expect(spotReceived[0]?.bar.takerBuyVolume).toBe("5.125");

    const pit = await foundation.queryPit({
      instrumentId: BINANCE_BTC_SPOT.instrumentId,
      timeframe: "1m",
      cutoffTs: t0 + 61_000,
      limitBars: 10,
      includeDerivatives: false,
    });
    expect(pit.bars).toHaveLength(1);
    expect(pit.bars[0]?.takerBuyVolume).toBe("5.125");
    expect(pit.bars[0]?.takerBuyQuoteVolume).toBe("461378.125");

    await foundation.close();
  });
});
