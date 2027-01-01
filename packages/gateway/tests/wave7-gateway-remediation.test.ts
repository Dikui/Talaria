import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type AgentReplaySessionRecord,
  type BarRecord,
  type Instrument,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { createMcpServer } from "../src/mcp-server.js";
import { PermissionGateway, type GatewayCallerContext } from "../src/permission-gateway.js";

const AGENT_CTX: GatewayCallerContext = { principal: "EXTERNAL_AGENT", actorId: "agent-1" };

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-w7-gw-"));
  tempDirs.push(dir);
  return dir;
}

function makeBar(tsEvent: number, price: string, instrumentId: string): BarRecord {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(price),
    high: assertDecimalStr(String(Number(price) + 2)),
    low: assertDecimalStr(String(Number(price) - 2)),
    close: assertDecimalStr(price),
    volume: assertDecimalStr("25"),
    isClosed: true,
  };
}

function makeTick(tsEvent: number, price: string, instrumentId: string): MarketTickEvent {
  return {
    instrumentId,
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    isBarClosed: true,
    bar: makeBar(tsEvent, price, instrumentId),
  };
}

async function setupEnv(instrumentId = "BINANCE:BTC-USDT-PERP", barCount = 25) {
  const baseTs = 1_700_000_400_000;
  const dir = makeTempDir();
  const bars: BarRecord[] = [];
  for (let i = 0; i < barCount; i += 1) {
    bars.push(makeBar(baseTs + i * 60_000, String(50000 + i * 10), instrumentId));
  }
  const feed = new FixtureMarketFeed({ bars });
  const clock = baseTs + barCount * 60_000;
  const now = () => clock;

  const instrument: Instrument = {
    instrumentId,
    venue: instrumentId.includes(":") ? instrumentId.split(":")[0]! : "BINANCE",
    symbol: instrumentId.includes(":") ? instrumentId.split(":")[1]! : instrumentId,
    baseAsset: "BTC",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.1"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 1,
    qtyScale: 3,
    minNotional: assertDecimalStr("5"),
    fundingIntervalHours: 8,
    active: true,
  };

  const df = new TalariaDataFoundation({ dataDir: dir, feed, now });
  df.registerInstrument(instrument);
  await df.backfill({ instrumentId, timeframe: "1m" });

  const core = new DeterministicCore({
    dataFoundation: df,
    dbPath: path.join(dir, "core_state.sqlite"),
    includeClassicIndicators: false,
    execution: {
      enabled: true,
      ledgerDbPath: path.join(dir, "execution_ledger.sqlite"),
    },
    now,
  });
  await core.initialize();
  await core.processMarketTick(
    makeTick(bars[bars.length - 1]!.tsEvent, bars[bars.length - 1]!.close, instrumentId),
  );

  const gateway = new PermissionGateway({
    dataFoundation: df,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    now,
  });

  cleanups.push(async () => {
    await gateway.dispose();
    core.close();
    await df.close();
  });

  return { baseTs, instrumentId, gateway };
}

async function connectMcp(
  gateway: PermissionGateway,
  options?: { replaySandboxSessionId?: string },
) {
  const mcp = createMcpServer(gateway, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "w7-mcp-client", version: "1.0.0" });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await clientTransport.close();
    await serverTransport.close();
  });
  return client;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const FORBIDDEN_TEXT_LEAKS = [
  "2024/01/01",
  "fixedQty=2",
  "USDT",
  "BTC",
  "Persona=",
  "promptPersona",
  "复核",
] as const;

function assertNoRound4Leaks(rawText: string, record: AgentReplaySessionRecord): void {
  for (const forbidden of FORBIDDEN_TEXT_LEAKS) {
    expect(rawText).not.toContain(forbidden);
  }
  expect(rawText).not.toMatch(/(?<!\d)1000(?!\d)/);
  if (record.error !== undefined) {
    expect(record.error).not.toContain("1000");
  }
  if (record.pendingWakeup) {
    expect(record.pendingWakeup.promptSummary).not.toContain("1000");
    expect(record.pendingWakeup.triggerReason).not.toContain("1000");
    for (const sig of record.pendingWakeup.pluginSignals) {
      expect(sig.title).not.toContain("1000");
    }
  }
  for (const tr of record.activeRunTraces) {
    expect(tr.triggerReason).not.toContain("1000");
    expect(tr.decision.rationale).not.toContain("1000");
  }
}

describe("Wave 7 Gateway Remediation (H13)", () => {
  it("keeps native HTF warnings in the anonymized replay without forwarding raw summaries", async () => {
    // No price series or ledger is needed to check the sandbox projection.
    const sessionId = "native-htf";
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const startTs = Date.UTC(2023, 0, 1);
    const endTs = startTs + 86_400_000;
    const timeframe = "4h";
    const getAgentReplaySession = vi.fn();
    const gateway = { getAgentReplaySession } as unknown as PermissionGateway;
    const sandbox = await connectMcp(gateway, { replaySandboxSessionId: sessionId });
    for (const reason of ["UNAVAILABLE", "STALE", "GAP", "BTC/USDT"]) {
      getAgentReplaySession.mockResolvedValueOnce({
        sessionId, instrumentId, startTs, endTs, timeframe, anonymized: true,
        request: {
          instrumentId, startTs, endTs, timeframe, strategy: { entryType: "MARKET" },
          driverMode: "external_mcp", anonymize: { enabled: true, aliasSymbol: "ASSET-A" },
        },
        progress: {}, runs: [], activeRunTraces: [],
        pendingWakeup: {
          timeframe, currentPrice: "100", markPrice: "100", atr14: "1",
          displayCutoffTs: 946_684_800_000, equity: "5000", availableMargin: "5000",
          activePosition: null, recentBars: [], pluginSignals: [], triggerReason: "BAR_CLOSE",
          promptSummary: "BTC/USDT 2023-01-01",
          higherTfWarning: { timeframe: "1d", reason, privateNote: instrumentId },
        },
      });
      const result = await sandbox.callTool({ name: "get_agent_replay_session", arguments: { sessionId } });
      expect(result.isError).toBeFalsy();
      const raw = (result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(raw).not.toMatch(/BTC|USDT|2023-01-01|privateNote/);
      const wake = (JSON.parse(raw) as AgentReplaySessionRecord).pendingWakeup!;
      if (reason === "BTC/USDT") {
        expect(wake.higherTfWarning).toBeUndefined();
      } else {
        expect(wake.higherTfWarning).toEqual({ timeframe: "1d", reason });
        expect(wake.promptSummary).toContain(`HTF(1d)=${reason}`);
      }
    }
  });

  it("rebuilds anonymized wakeup promptSummary strictly from structured fields and excludes Round 4 promptPersona leaks", async () => {
    const leakyPersona = "复核 BTC/USDT @ 1000, 2024/01/01, fixedQty=2";
    const { baseTs, instrumentId, gateway } = await setupEnv("BINANCE:BTC-USDT-PERP", 25);
    const mainMcp = await connectMcp(gateway);

    const createRes = await mainMcp.callTool({
      name: "create_agent_replay_session",
      arguments: {
        instrumentId,
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 20 * 60_000,
        warmupBars: 5,
        initialCapital: "5000",
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        promptPersona: leakyPersona,
        strategy: {
          entryType: "MARKET",
          rUnitPct: "1",
          fixedStopLossPct: "2",
          takeProfitRR: "2",
        },
        anonymize: {
          enabled: true,
          aliasSymbol: "ASSET-A",
          normalizePriceBase: "100",
        },
      },
    });
    expect(createRes.isError).toBeFalsy();
    const createRaw = (createRes as { content: Array<{ text: string }> }).content[0]!.text;
    const created = JSON.parse(createRaw) as AgentReplaySessionRecord;

    expect(created.request.promptPersona).toBeUndefined();
    expect(created.pendingWakeup).not.toBeNull();
    expect(created.pendingWakeup!.promptSummary).toContain("Symbol=ASSET-A TF=1m");
    expect(created.pendingWakeup!.promptSummary).toContain("Cutoff=");
    expect(created.pendingWakeup!.promptSummary).toContain("Price=");
    expect(created.pendingWakeup!.promptSummary).toContain("ATR14=");
    expect(created.pendingWakeup!.promptSummary).toContain("Equity=");
    expect(created.pendingWakeup!.promptSummary).toContain("Avail=");
    expect(created.pendingWakeup!.promptSummary).toContain("Trigger=");
    expect(created.pendingWakeup!.promptSummary).toContain("Position=");
    assertNoRound4Leaks(createRaw, created);

    // Retrieve via main MCP get_agent_replay_session
    const mainGetRes = await mainMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(mainGetRes.isError).toBeFalsy();
    const mainGetRaw = (mainGetRes as { content: Array<{ text: string }> }).content[0]!.text;
    assertNoRound4Leaks(mainGetRaw, JSON.parse(mainGetRaw) as AgentReplaySessionRecord);

    // Retrieve via sandbox MCP get_agent_replay_session
    const sandboxMcp = await connectMcp(gateway, { replaySandboxSessionId: created.sessionId });
    const sandboxGetRes = await sandboxMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(sandboxGetRes.isError).toBeFalsy();
    const sandboxGetRaw = (sandboxGetRes as { content: Array<{ text: string }> }).content[0]!.text;
    assertNoRound4Leaks(sandboxGetRaw, JSON.parse(sandboxGetRaw) as AgentReplaySessionRecord);

    // Step and cancel via main MCP must remain redacted too
    const stepRes = await mainMcp.callTool({
      name: "submit_agent_replay_decision",
      arguments: {
        sessionId: created.sessionId,
        action: "HOLD",
        rationale: "Hold on ASSET-A",
      },
    });
    expect(stepRes.isError).toBeFalsy();
    const stepRaw = (stepRes as { content: Array<{ text: string }> }).content[0]!.text;
    assertNoRound4Leaks(stepRaw, JSON.parse(stepRaw) as AgentReplaySessionRecord);

    const cancelRes = await mainMcp.callTool({
      name: "cancel_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(cancelRes.isError).toBeFalsy();
    const cancelRaw = (cancelRes as { content: Array<{ text: string }> }).content[0]!.text;
    assertNoRound4Leaks(cancelRaw, JSON.parse(cancelRaw) as AgentReplaySessionRecord);
  });

  it("rebuilds legacy baked promptSummary, preserves structured fields, and scrubs slash dates, quote pairs, and persona text", async () => {
    const leakyPersona = "复核 BTC/USDT @ 1000, 2024/01/01, fixedQty=2";
    const { baseTs, instrumentId, gateway } = await setupEnv("OKX:BTCUSDT", 25);
    const created = await gateway.createAgentReplaySession(AGENT_CTX, {
      instrumentId,
      timeframe: "1m",
      startTs: baseTs,
      endTs: baseTs + 20 * 60_000,
      warmupBars: 5,
      initialCapital: assertDecimalStr("5000"),
      driverMode: "external_mcp",
      triggerMode: "bar_close",
      decisionStrideBars: 4,
      strategy: {
        entryType: "MARKET",
        rUnitPct: assertDecimalStr("1"),
        fixedStopLossPct: assertDecimalStr("2"),
        takeProfitRR: assertDecimalStr("2"),
      },
      anonymize: {
        enabled: true,
        aliasSymbol: "ASSET-A",
        normalizePriceBase: assertDecimalStr("100"),
      },
    });

    const baseWakeup = created.pendingWakeup!;
    vi.spyOn(gateway, "getAgentReplaySession").mockResolvedValueOnce({
      ...created,
      error: "ERR BTC/USDT on 2024/01/01 09:15:00 | Persona=复核 BTC/USDT @ 1000, 2024/01/01, fixedQty=2",
      activeRunTraces: [
        {
          traceId: "tr-w7-1",
          runIndex: 0,
          wakeupIndex: 1,
          tsEvent: baseTs,
          displayTs: 946_684_800_000,
          triggerReason: "Trigger BTC/USDT ETH/USDT 2024/01/01T12:34:56.789Z",
          anonymized: true,
          marketPrice: assertDecimalStr("100"),
          decision: {
            action: "HOLD",
            rationale: "Checked BTC/USDT, ETH/USDT, ASSET-A/USDT on 2024/01/01",
          },
          effectiveLatencyMs: 50,
          executionOutcome: "APPLIED",
          outcomeDetail: "ok",
          equityAtDecision: assertDecimalStr("5000"),
        },
      ],
      pendingWakeup: {
        ...baseWakeup,
        triggerReason: "BAR_CLOSE BTC/USDT 2024/01/01",
        activePosition: {
          roundId: "r-w7-1",
          direction: "long",
          qty: assertDecimalStr("1.5"),
          entryAvgPrice: assertDecimalStr("100"),
          stopLossPrice: assertDecimalStr("98"),
          unrealizedPnl: assertDecimalStr("3"),
          openedDisplayTs: 946_684_800_000,
        },
        marketRegime: {
          timeframe: "1m",
          regimeCode: 1,
          regimeLabel: "TREND_MODERATE",
          bftr: assertDecimalStr("0.65"),
          cleanScore: assertDecimalStr("0.8"),
          volRatio: assertDecimalStr("1.2"),
          extraSecretField: "should-not-leak",
        } as never,
        higherTfRegime: {
          timeframe: "5m",
          regimeCode: 2,
          regimeLabel: "TREND_EXPANSION",
          bftr: assertDecimalStr("0.8"),
          cleanScore: assertDecimalStr("0.9"),
          volRatio: assertDecimalStr("1.4"),
        },
        higherTfStructure: {
          timeframe: "5m",
          trendBias: "bullish",
        },
        keyLevels: [
          {
            timeframe: "5m",
            source: "swing_high",
            role: "resistance",
            price: assertDecimalStr("105"),
            distancePct: assertDecimalStr("5"),
          },
          {
            timeframe: "5m",
            source: "swing_low",
            role: "support",
            price: assertDecimalStr("95"),
            distancePct: assertDecimalStr("-5"),
          },
        ],
        pluginSignals: [
          {
            pluginId: "signal.test",
            direction: "long",
            title: "Signal BTC/USDT @ 2024/01/01 | Persona=复核 BTC/USDT @ 1000, 2024/01/01, fixedQty=2",
          },
        ],
        // Legacy/mocked record with baked Persona segment even when request.promptPersona is absent
        promptSummary: `Symbol=ASSET-A TF=1m | Persona=${leakyPersona}`,
      },
    });

    const sandboxMcp = await connectMcp(gateway, { replaySandboxSessionId: created.sessionId });
    const res = await sandboxMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(res.isError).toBeFalsy();
    const rawText = (res as { content: Array<{ text: string }> }).content[0]!.text;
    const redacted = JSON.parse(rawText) as AgentReplaySessionRecord;

    expect(rawText).not.toContain("should-not-leak");
    assertNoRound4Leaks(rawText, redacted);

    expect(redacted.error).toBe("Anonymized agent replay execution failed");
    expect(redacted.activeRunTraces[0]?.triggerReason).toBe(
      "Trigger ASSET-A ASSET-A [REDACTED_DATE]",
    );
    expect(redacted.activeRunTraces[0]?.decision.rationale).toBe(
      "Checked ASSET-A, ASSET-A, ASSET-A on [REDACTED_DATE]",
    );
    expect(redacted.pendingWakeup?.triggerReason).toBe("BAR_CLOSE ASSET-A [REDACTED_DATE]");
    expect(redacted.pendingWakeup?.pluginSignals[0]?.title).toBe(
      "Signal ASSET-A @ [REDACTED_DATE]",
    );
    const summary = redacted.pendingWakeup?.promptSummary ?? "";
    expect(summary).toContain("Symbol=ASSET-A TF=1m");
    expect(summary).toContain("Trigger=BAR_CLOSE ASSET-A [REDACTED_DATE]");
    expect(summary).toContain("Position=OPEN LONG qty=1.5 entry=100 sl=98 upnl=3");
    expect(summary).toContain("Regime(1m)=1:TREND_MODERATE bftr=0.65 clean=0.8");
    expect(summary).toContain("HTF(5m)=2:TREND_EXPANSION bftr=0.8");
    expect(summary).toContain("HTF_Bias(5m)=bullish");
    expect(summary).toContain("Levels=[5m:resistance@105(+5%),5m:support@95(-5%)]");

    // Also verify literal promptPersona text echoed in free-form fields is scrubbed when present on request
    vi.spyOn(gateway, "getAgentReplaySession").mockResolvedValueOnce({
      ...created,
      request: {
        ...created.request,
        promptPersona: leakyPersona,
      },
      error: `Failed while applying ${leakyPersona}`,
      activeRunTraces: [
        {
          traceId: "tr-w7-2",
          runIndex: 0,
          wakeupIndex: 1,
          tsEvent: baseTs,
          displayTs: 946_684_800_000,
          triggerReason: "BAR_CLOSE",
          anonymized: true,
          marketPrice: assertDecimalStr("100"),
          decision: {
            action: "HOLD",
            rationale: `Checked ${leakyPersona}`,
          },
          effectiveLatencyMs: 50,
          executionOutcome: "APPLIED",
          outcomeDetail: "ok",
          equityAtDecision: assertDecimalStr("5000"),
        },
      ],
      pendingWakeup: {
        ...baseWakeup,
        promptSummary: `Symbol=ASSET-A TF=1m | Persona=${leakyPersona}`,
      },
    });
    const resLiteral = await sandboxMcp.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(resLiteral.isError).toBeFalsy();
    const rawLiteral = (resLiteral as { content: Array<{ text: string }> }).content[0]!.text;
    const redactedLiteral = JSON.parse(rawLiteral) as AgentReplaySessionRecord;
    assertNoRound4Leaks(rawLiteral, redactedLiteral);
  });

  it("leaves non-anonymized replay sessions untouched on main MCP", async () => {
    const { baseTs, instrumentId, gateway } = await setupEnv("BINANCE:BTC-USDT-PERP", 25);
    const mainMcp = await connectMcp(gateway);

    const createRes = await mainMcp.callTool({
      name: "create_agent_replay_session",
      arguments: {
        instrumentId,
        timeframe: "1m",
        startTs: baseTs,
        endTs: baseTs + 20 * 60_000,
        warmupBars: 5,
        initialCapital: "5000",
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        promptPersona: "Review BTC/USDT context",
        strategy: {
          entryType: "MARKET",
          rUnitPct: "1",
          fixedStopLossPct: "2",
          takeProfitRR: "2",
        },
      },
    });
    expect(createRes.isError).toBeFalsy();
    const created = JSON.parse(
      (createRes as { content: Array<{ text: string }> }).content[0]!.text,
    ) as AgentReplaySessionRecord;
    expect(created.anonymized).toBe(false);
    expect(created.instrumentId).toBe(instrumentId);
    expect(created.request.promptPersona).toBe("Review BTC/USDT context");
  });
});
