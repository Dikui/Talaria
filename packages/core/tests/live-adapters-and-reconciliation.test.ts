import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOOP_HEALTH_READER,
  NOOP_HEALTH_REPORTER,
  assertDecimalStr,
  type Instrument,
  type InstrumentCatalog,
  type SystemAnomalyRecord,
} from "@talaria/types";
import { CoreEventStreamImpl } from "../src/event-stream.js";
import {
  BinanceFuturesExecutionAdapter,
  EncryptedFileCredentialVault,
  ExecutionEngine,
  ExecutionOutbox,
  OkxV5ExecutionAdapter,
  ReconciliationEngine,
  TwoPhaseLedger,
  VenueAmbiguousError,
  createDefaultSubAccountConfig,
  parseBinancePrivateStreamEvent,
  parseOkxPrivateStreamEvent,
} from "../src/execution/index.js";

const tempDirs: string[] = [];
const engines: ExecutionEngine[] = [];
const ledgers: TwoPhaseLedger[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-live-2c-"));
  tempDirs.push(dir);
  return dir;
}

function makeBinanceInst(): Instrument {
  return {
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
}

function makeOkxInst(): Instrument {
  return {
    instrumentId: "OKX:BTC-USDT-PERP",
    venue: "okx",
    symbol: "BTC/USDT:USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    contractSize: assertDecimalStr("0.01"),
    active: true,
  };
}

function makeCatalog(items: readonly Instrument[]): InstrumentCatalog {
  return {
    get: (id) => items.find((i) => i.instrumentId === id) ?? null,
    list: () => items,
    findBySymbol: (v, s) => items.find((i) => i.venue === v && i.symbol === s) ?? null,
  };
}

afterEach(() => {
  while (engines.length > 0) {
    engines.pop()?.close();
  }
  while (ledgers.length > 0) {
    ledgers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("Phase 2C: Encrypted Vault, Binance/OKX Protocol Adapters, Outbox & Fail-Closed Reconciliation", () => {
  it("persists encrypted credentials with 0o600 permissions and never exposes secrets in slot listings", () => {
    const dir = makeTempDir();
    const vaultPath = path.join(dir, "vault.enc.json");
    const vault = new EncryptedFileCredentialVault({ filePath: vaultPath });

    const info = vault.setCredentials({
      venue: "binance",
      slotId: "binance-main",
      apiKey: "ABCDEF1234567890WXYZ",
      apiSecret: "super-secret-hmac-key",
      testnet: true,
      updatedTs: 1_700_000_000_000,
    });
    expect(info.keyHint).toBe("ABCD...WXYZ");
    const rawDisk = readFileSync(vaultPath, "utf8");
    expect(rawDisk).not.toContain("super-secret-hmac-key");
    expect(rawDisk).not.toContain("ABCDEF1234567890WXYZ");

    const mode = statSync(vaultPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const slots = vault.listCredentialSlots();
    expect(slots).toHaveLength(1);
    expect(JSON.stringify(slots)).not.toContain("super-secret-hmac-key");

    const reloaded = new EncryptedFileCredentialVault({ filePath: vaultPath });
    expect(reloaded.getCredentials("binance-main")?.apiSecret).toBe("super-secret-hmac-key");
    expect(reloaded.deleteCredentials("binance-main")).toBe(true);
    expect(reloaded.getCredentials("binance-main")).toBeNull();
  });

  it("routes Binance USD-M conditional stops to /fapi/v1/algoOrder, replaces via cancel+create, and parses ALGO_UPDATE", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? String(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.includes("/fapi/v1/order") && method === "POST") {
        return new Response(
          JSON.stringify({
            orderId: 991001,
            clientOrderId: "cid-entry-1",
            status: "FILLED",
            executedQty: "0.050",
            avgPrice: "50000.0",
            updateTime: 1_700_000_001_000,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/fapi/v1/algoOrder") && method === "POST") {
        return new Response(
          JSON.stringify({
            algoId: 881002,
            clientAlgoId: "sl-algo-2",
            algoStatus: "NEW",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/fapi/v1/algoOrder") && method === "DELETE") {
        return new Response(JSON.stringify({ code: 200, msg: "success" }), { status: 200 });
      }
      if (url.includes("/fapi/v1/leverageBracket")) {
        return new Response(
          JSON.stringify([
            {
              symbol: "BTCUSDT",
              brackets: [
                {
                  bracket: 1,
                  initialLeverage: 125,
                  notionalFloor: 0,
                  notionalCap: 50000,
                  maintMarginRatio: 0.004,
                  cum: 0,
                },
              ],
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/fapi/v1/income")) {
        return new Response(
          JSON.stringify([
            {
              symbol: "BTCUSDT",
              incomeType: "FUNDING_FEE",
              income: "-1.25",
              asset: "USDT",
              time: 1_700_000_005_000,
              tranId: "tr-fund-1",
            },
          ]),
          { status: 200 },
        );
      }
      return new Response("[]", { status: 200 });
    };

    const adapter = new BinanceFuturesExecutionAdapter({
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
    });
    const inst = makeBinanceInst();

    const entryAck = await adapter.submitOrder({
      subAccountId: "live-bn",
      roundId: "r-1",
      instrument: inst,
      clientOrderId: "cid-entry-1",
      side: "BUY",
      type: "POST_ONLY",
      purpose: "ENTRY",
      qty: assertDecimalStr("0.05"),
      price: assertDecimalStr("50000"),
      reduceOnly: false,
      postOnly: true,
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1_700_000_000_000,
    });
    expect(entryAck.exchangeOrderId).toBe("991001");
    expect(calls[0]?.body).toContain("timeInForce=GTX");
    expect(calls[0]?.body).toContain("positionSide=BOTH");

    const replacedStop = await adapter.replaceStopOrder({
      subAccountId: "live-bn",
      roundId: "r-1",
      instrument: inst,
      oldClientOrderId: "sl-algo-1",
      oldAlgoOrderId: "881001",
      newClientOrderId: "sl-algo-2",
      side: "SELL",
      qty: assertDecimalStr("0.05"),
      stopPrice: assertDecimalStr("49200"),
      marginMode: "isolated",
      leverage: 10,
      tsUtc: 1_700_000_002_000,
    });
    expect(replacedStop.algoOrderId).toBe("881002");
    expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/fapi/v1/algoOrder"))).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/fapi/v1/algoOrder") && c.body?.includes("algoType=CONDITIONAL"))).toBe(true);

    const brackets = await adapter.queryLeverageBrackets(inst);
    expect(brackets[0]?.maintMarginRatio).toBe("0.004");
    const fundings = await adapter.queryFundingHistory();
    expect(fundings[0]?.amount).toBe("-1.25");

    const algoEvt = parseBinancePrivateStreamEvent({
      e: "ALGO_UPDATE",
      E: 1_700_000_010_000,
      o: { caid: "sl-algo-2", aid: 881002, s: "BTCUSDT", S: "SELL", X: "TRIGGERED", tp: "49200", q: "0.05" },
    });
    expect(algoEvt.kind).toBe("ALGO_UPDATE");
    expect(algoEvt.orderUpdate?.status).toBe("FILLED");
    expect(algoEvt.orderUpdate?.algoOrderId).toBe("881002");
  });

  it("supports OKX v5 attachAlgoOrds, ctVal contract conversion, mgnRatio, and orders-algo WS parsing", async () => {
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ url, body });

      if (url.endsWith("/api/v5/trade/order")) {
        return new Response(
          JSON.stringify({
            code: "0",
            data: [{ ordId: "okx-ord-1", clOrdId: "okx-cid-1", attachAlgoId: "okx-algo-1", sCode: "0" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v5/account/positions")) {
        return new Response(
          JSON.stringify({
            code: "0",
            data: [
              {
                instId: "BTC-USDT-SWAP",
                pos: "5",
                posSide: "net",
                avgPx: "50000",
                markPx: "50500",
                upl: "25",
                mgnMode: "isolated",
                lever: "10",
                mgnRatio: "12.5",
                uTime: "1700000002000",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: "0", data: [] }), { status: 200 });
    };

    const inst = makeOkxInst(); // ctVal = 0.01
    const adapter = new OkxV5ExecutionAdapter({
      apiKey: "okx-key",
      apiSecret: "okx-sec",
      passphrase: "pass",
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
    });

    const ack = await adapter.submitOrder({
      subAccountId: "live-okx",
      roundId: "r-okx-1",
      instrument: inst,
      clientOrderId: "okx-cid-1",
      side: "BUY",
      type: "LIMIT",
      purpose: "ENTRY",
      qty: assertDecimalStr("0.05"), // 0.05 BTC / 0.01 ctVal = 5 contracts
      price: assertDecimalStr("50000"),
      reduceOnly: false,
      postOnly: false,
      marginMode: "isolated",
      leverage: 10,
      attachStopLoss: {
        clientOrderId: "okx-sl-1",
        stopPrice: assertDecimalStr("49000"),
      },
      tsUtc: 1_700_000_000_000,
    });
    expect(ack.attachStopAlgoOrderId).toBe("okx-algo-1");
    expect(requests[0]?.body?.sz).toBe("5");
    expect(requests[0]?.body?.posSide).toBe("net");
    expect((requests[0]?.body?.attachAlgoOrds as Array<Record<string, unknown>>)?.[0]?.slOrdPx).toBe("-1");

    const positions = await adapter.queryPositions(inst);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.qty).toBe("0.05"); // 5 contracts * 0.01 ctVal
    expect(positions[0]?.marginRatio).toBe("12.5");

    const wsPos = parseOkxPrivateStreamEvent({
      arg: { channel: "positions" },
      data: [{ instId: "BTC-USDT-SWAP", pos: "5", avgPx: "50000", markPx: "50500", mgnRatio: "12.5", fundingFee: "-0.5", upl: "25", uTime: "1700000002000" }],
    });
    expect(wsPos.positions?.[0]?.mgnRatio).toBe("12.5");
    expect(wsPos.positions?.[0]?.fundingFee).toBe("-0.5");
  });

  it("persists outbox before dispatch, blocks blind retry on UNKNOWN, and reconciles fail-closed", async () => {
    const ledger = new TwoPhaseLedger();
    ledgers.push(ledger);
    const sub = createDefaultSubAccountConfig("live-bn", 1_700_000_000_000, {
      mode: "live",
      venue: "binance",
    });
    ledger.ensureSubAccount(sub);
    const inst = makeBinanceInst();

    const outbox = new ExecutionOutbox(ledger, () => 1_700_000_000_000);
    const req = {
      subAccountId: "live-bn",
      roundId: "r-out-1",
      instrument: inst,
      clientOrderId: "taloutbox001",
      side: "BUY" as const,
      type: "LIMIT" as const,
      purpose: "ENTRY" as const,
      qty: assertDecimalStr("0.05"),
      price: assertDecimalStr("50000"),
      reduceOnly: false,
      postOnly: false,
      marginMode: "isolated" as const,
      leverage: 10,
      tsUtc: 1_700_000_000_000,
    };

    // Simulate HTTP 504 timeout -> marked UNKNOWN, blind retry blocked
    const first = await outbox.dispatchWithUnknownProtection(req, async () => {
      throw new Error("504 Gateway Timeout");
    });
    expect(first.ambiguous).toBe(true);
    expect(first.record.status).toBe("UNKNOWN");

    await expect(
      outbox.dispatchWithUnknownProtection(req, async () => {
        throw new Error("Should not be called");
      }),
    ).rejects.toThrow(VenueAmbiguousError);

    // Reconciliation engine tests
    const escalations: Array<{ mode: string; reason: string }> = [];
    const anomalies: SystemAnomalyRecord[] = [];
    const reporter = {
      ...NOOP_HEALTH_REPORTER,
      reportAnomaly: (a: unknown) => anomalies.push(a as SystemAnomalyRecord),
    };
    const reconciler = new ReconciliationEngine({
      ledger,
      outbox,
      healthReporter: reporter,
      resolveInstrument: (id) => (id === inst.instrumentId ? inst : null),
      onModeEscalation: (nextMode, reason) => escalations.push({ mode: nextMode, reason }),
      now: () => 1_700_000_010_000,
    });

    // 1) Timeout/error during reconcile -> STRICT FAIL-CLOSED (LATCHED_STOP, never infers zero)
    const timeoutAdapter = new BinanceFuturesExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      fetchImpl: async () => {
        throw new Error("ETIMEDOUT");
      },
    });
    const failedReport = await reconciler.reconcile({
      subAccount: sub,
      adapter: timeoutAdapter,
      trigger: "startup",
      currentMode: "ACTIVE",
    });
    expect(failedReport.status).toBe("FAILED_CLOSED");
    expect(failedReport.recommendedMode).toBe("LATCHED_STOP");
    expect(escalations.some((e) => e.mode === "LATCHED_STOP")).toBe(true);

    // 2) Resolve UNKNOWN outbox & detect unknown venue position -> LATCHED_STOP
    const unknownPosAdapter = new BinanceFuturesExecutionAdapter({
      apiKey: "k",
      apiSecret: "s",
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("/fapi/v1/order")) {
          return new Response(JSON.stringify({ msg: "Order does not exist" }), { status: 400 });
        }
        if (u.includes("/fapi/v1/algoOrder")) {
          return new Response(JSON.stringify({ msg: "Not found" }), { status: 404 });
        }
        if (u.includes("/fapi/v2/positionRisk")) {
          return new Response(
            JSON.stringify([
              {
                symbol: "BTCUSDT",
                positionAmt: "0.100",
                entryPrice: "50000",
                markPrice: "50100",
                unRealizedProfit: "10",
                marginType: "isolated",
                leverage: "10",
              },
            ]),
            { status: 200 },
          );
        }
        return new Response("[]", { status: 200 });
      },
    });

    const mismatchReport = await reconciler.reconcile({
      subAccount: sub,
      adapter: unknownPosAdapter,
      trigger: "periodic",
      currentMode: "ACTIVE",
    });
    expect(mismatchReport.resolvedUnknownOutbox).toBe(1);
    expect(ledger.getOutboxRecord("taloutbox001")?.status).toBe("VOIDED");
    expect(mismatchReport.status).toBe("DISCREPANCY_LATCHED");
    expect(mismatchReport.discrepancies.some((d) => d.kind === "UNKNOWN_VENUE_POSITION")).toBe(true);

    // 3) ExecutionEngine.setMode("ACTIVE") fails closed when live reconciliation fails
    const stream = new CoreEventStreamImpl();
    const engine = new ExecutionEngine({
      eventStream: stream,
      instrumentCatalog: makeCatalog([inst]),
      initialMode: "ANALYSIS_ONLY",
      allowLiveTrading: true,
      now: () => 1_700_000_020_000,
      healthReader: NOOP_HEALTH_READER,
      defaultSubAccount: createDefaultSubAccountConfig("live-bn-eng", 1_700_000_000_000, {
        mode: "live",
        venue: "binance",
      }),
    });
    engines.push(engine);
    engine.registerVenueAdapter("live-bn-eng", timeoutAdapter);
    await expect(
      engine.setMode("ACTIVE", "human-1", "Try go live", "HUMAN"),
    ).rejects.toThrow(/RECONCILIATION_BLOCKED_ACTIVE/);
    expect(engine.mode).toBe("LATCHED_STOP");
    expect(anomalies.length).toBeGreaterThan(0);
  });
});
