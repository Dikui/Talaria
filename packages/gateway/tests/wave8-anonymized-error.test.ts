import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type Instrument,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { createMcpServer } from "../src/mcp-server.js";
import { PermissionGateway } from "../src/permission-gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-w8-gw-"));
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
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function connectMcp(
  gateway: PermissionGateway,
  options?: { replaySandboxSessionId?: string },
) {
  const mcp = createMcpServer(gateway, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "w8-mcp-client", version: "1.0.0" });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await clientTransport.close();
    await serverTransport.close();
  });
  return client;
}

describe("Wave 8 H13 anonymized replay failure projection", () => {
  it("redacts raw instrument IDs and timestamps from MCP errors in both sandbox and main servers while keeping internal audit details", async () => {
    const instrumentId = "BINANCE:BTCUSDT";
    const startTs = 1_704_067_200_000; // 2024-01-01T00:00:00.000Z
    const primaryTfMs = 5 * 60_000;
    const subTfMs = 60_000;
    const primaryBars: BarRecord[] = [];
    const subBars: BarRecord[] = [];

    // 100 primary 5m bars: bar index 60 (tsEvent = 1_704_085_200_000, closeTs = 1_704_085_500_000) arrives late (+90_000ms -> 1_704_085_590_000)
    // while sub-bars arrive at closeTs + 250ms, causing strict monotonic arrival inversion after bar 60 closes.
    for (let i = 0; i < 100; i += 1) {
      const tsEvent = startTs + i * primaryTfMs;
      const closeTs = tsEvent + primaryTfMs;
      const delay = i === 60 ? 90_000 : 250;
      primaryBars.push({
        instrumentId,
        timeframe: "5m",
        tsEvent,
        tsAvailable: closeTs + delay,
        sourceTsAvailable: closeTs + delay,
        open: assertDecimalStr("42000"),
        high: assertDecimalStr("42050"),
        low: assertDecimalStr("41950"),
        close: assertDecimalStr("42010"),
        volume: assertDecimalStr("10"),
        isClosed: true,
      });
    }
    for (let i = 0; i < 500; i += 1) {
      const tsEvent = startTs + i * subTfMs;
      const closeTs = tsEvent + subTfMs;
      subBars.push({
        instrumentId,
        timeframe: "1m",
        tsEvent,
        tsAvailable: closeTs + 250,
        sourceTsAvailable: closeTs + 250,
        open: assertDecimalStr("42000"),
        high: assertDecimalStr("42020"),
        low: assertDecimalStr("41980"),
        close: assertDecimalStr("42010"),
        volume: assertDecimalStr("2"),
        isClosed: true,
      });
    }

    const dir = makeTempDir();
    const endTs = startTs + 100 * primaryTfMs - 1;
    const nowTs = startTs + 120 * primaryTfMs;
    const instrument: Instrument = {
      instrumentId,
      venue: "binance",
      symbol: "BTC/USDT:USDT",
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

    const feed = new FixtureMarketFeed({ bars: [...primaryBars, ...subBars] });
    const df = new TalariaDataFoundation({ dataDir: dir, feed, now: () => nowTs });
    df.registerInstrument(instrument);
    await df.backfill({ instrumentId, timeframe: "5m" });
    await df.backfill({ instrumentId, timeframe: "1m" });

    const core = new DeterministicCore({
      dataFoundation: df,
      dbPath: path.join(dir, "core_state.sqlite"),
      includeClassicIndicators: false,
      execution: {
        enabled: true,
        ledgerDbPath: path.join(dir, "execution_ledger.sqlite"),
      },
      now: () => nowTs,
    });
    await core.initialize();
    const tick: MarketTickEvent = {
      instrumentId,
      timeframe: "1m",
      tsEvent: subBars[subBars.length - 1]!.tsEvent,
      tsAvailable: subBars[subBars.length - 1]!.tsAvailable,
      isBarClosed: true,
      bar: subBars[subBars.length - 1]!,
    };
    await core.processMarketTick(tick);

    const gateway = new PermissionGateway({
      dataFoundation: df,
      core,
      dbPath: path.join(dir, "gateway.sqlite"),
      now: () => nowTs,
    });
    cleanups.push(async () => {
      await gateway.dispose();
      core.close();
      await df.close();
    });

    const forbidden = [
      "BINANCE",
      "BTC",
      "USDT",
      "1704085500000",
      "1704085560250",
      "1704085590000",
      "2024",
    ] as const;

    const assertNoLeak = (rawText: string) => {
      for (const token of forbidden) {
        expect(rawText).not.toContain(token);
      }
    };

    // Exercise both sandboxed MCP and main MCP
    for (const mode of ["sandbox", "main"] as const) {
      const created = await gateway.createAgentReplaySession(
        { principal: "EXTERNAL_AGENT", actorId: "agent-w8" },
        {
          instrumentId,
          timeframe: "5m",
          startTs,
          endTs,
          warmupBars: 59,
          driverMode: "external_mcp",
          triggerMode: "bar_close",
          decisionStrideBars: 1,
          availabilityMode: "strict_pit",
          strictPitMaxFirstArrivalDelayMs: 120_000,
          compareWithDeterministicBaseline: false,
          strategy: {
            directionFilter: "both",
            stopLossAtrMultiplier: assertDecimalStr("2"),
            takeProfitRR: assertDecimalStr("2"),
            rUnitPct: assertDecimalStr("1"),
            leverage: 5,
            marginMode: "isolated",
          },
          anonymize: {
            enabled: true,
            aliasSymbol: "ASSET-X",
          },
        },
      );

      const client = await connectMcp(
        gateway,
        mode === "sandbox" ? { replaySandboxSessionId: created.sessionId } : undefined,
      );

      // Submit HOLD on wakeup 1 (bar 60 closes at 1_704_085_500_000, available 1_704_085_590_000) ->
      // advancing to bar 61's 1m sub-bar (available 1_704_085_560_250) triggers strict monotonic inversion error.
      let sawError = false;
      for (let i = 0; i < 5; i += 1) {
        const res = await client.callTool({
          name: "submit_agent_replay_decision",
          arguments: {
            sessionId: created.sessionId,
            action: "HOLD",
            rationale: "hold",
          },
        });
        const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
        assertNoLeak(text);
        if (res.isError) {
          sawError = true;
          const parsed = JSON.parse(text) as { error: string; code: string; statusCode?: number };
          expect(parsed.code).toBe("AGENT_REPLAY_FAILED");
          expect(parsed.statusCode).toBe(500);
          expect(parsed.error).toContain("strict point-in-time");
          break;
        }
      }
      expect(sawError).toBe(true);

      // Reading the failed session via MCP must also stay redacted
      const getRes = await client.callTool({
        name: "get_agent_replay_session",
        arguments: { sessionId: created.sessionId },
      });
      const getText = (getRes.content as Array<{ type: string; text: string }>)[0]!.text;
      assertNoLeak(getText);
      const getJson = JSON.parse(getText) as { status: string; error?: string };
      expect(getJson.status).toBe("failed");
      expect(getJson.error).toContain("strict point-in-time");

      if (mode === "main") {
        const listRes = await client.callTool({
          name: "list_agent_replay_sessions",
          arguments: { limit: 10 },
        });
        const listText = (listRes.content as Array<{ type: string; text: string }>)[0]!.text;
        assertNoLeak(listText);
      }

      // Internal controlled audit log still preserves raw diagnostic context
      const internalAudits = await gateway.listAuditRecords(
        { principal: "HUMAN", actorId: "human-audit" },
        { limit: 50 },
      );
      expect(
        internalAudits.some(
          (a) => a.decision === "DENY" && a.reason.includes(instrumentId),
        ),
      ).toBe(true);
    }
  });
});
