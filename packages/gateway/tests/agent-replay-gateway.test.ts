import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type AgentReplaySessionRecord,
  type AgentReplaySessionSummary,
  type AuditRecord,
  type BarRecord,
  type MarketTickEvent,
} from "@talaria/types";
import { FixtureMarketFeed, TalariaDataFoundation } from "@talaria/data-foundation";
import { DeterministicCore } from "@talaria/core";
import { GatewayServer } from "../src/http-server.js";
import { AGENT_REPLAY_SANDBOX_TOOL_NAMES } from "../src/mcp-server.js";
import { PermissionGateway } from "../src/permission-gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-ar-gw-"));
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

function makeBar(tsEvent: number, price: string): BarRecord {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    open: assertDecimalStr(price),
    high: assertDecimalStr(String(Number(price) + 25)),
    low: assertDecimalStr(String(Number(price) - 25)),
    close: assertDecimalStr(price),
    volume: assertDecimalStr("30"),
    isClosed: true,
  };
}

function makeTick(tsEvent: number, price: string): MarketTickEvent {
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
    tsEvent,
    tsAvailable: tsEvent + 60_000,
    isBarClosed: true,
    bar: makeBar(tsEvent, price),
  };
}

function parseMcpText(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || !first.text) {
    throw new Error("Missing MCP text content");
  }
  return JSON.parse(first.text);
}

async function setupAgentReplayGateway() {
  const dir = makeTempDir();
  const baseTs = 1_700_000_400_000;
  const bars: BarRecord[] = [];
  for (let i = 0; i < 30; i += 1) {
    bars.push(makeBar(baseTs + i * 60_000, String(50000 + i * 20)));
  }
  const feed = new FixtureMarketFeed({ bars });
  const clock = baseTs + 30 * 60_000;
  const now = () => clock;

  const df = new TalariaDataFoundation({
    dataDir: dir,
    feed,
    now,
  });
  await df.backfill({
    instrumentId: "BTC-USDT-PERP",
    timeframe: "1m",
  });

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
  await core.processMarketTick(makeTick(clock - 60_000, "50580"));

  const llmFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: "HOLD",
                rationale: "Mock LLM endpoint hold",
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const gateway = new PermissionGateway({
    dataFoundation: df,
    core,
    dbPath: path.join(dir, "gateway.sqlite"),
    llmFetch,
    now,
  });
  const server = new GatewayServer({
    gateway,
    dataDir: dir,
    port: 0,
    now,
  });
  const started = await server.start();

  cleanups.push(async () => {
    await server.stop();
    await gateway.dispose();
    core.close();
    await df.close();
  });

  return {
    baseUrl: started.baseUrl,
    mcpUrl: started.mcpUrl,
    humanToken: started.tokens.HUMAN,
    agentToken: started.tokens.EXTERNAL_AGENT,
    gateway,
    startTs: baseTs,
    endTs: bars[bars.length - 1]!.tsEvent,
  };
}

describe("Agent Replay Gateway HTTP & MCP Integration", () => {
  it("supports HTTP agent replay lifecycle and strips llmEndpoint apiKey from responses and audits", async () => {
    const env = await setupAgentReplayGateway();
    const headers = {
      authorization: `Bearer ${env.humanToken}`,
      "content-type": "application/json",
    };

    const createRes = await fetch(`${env.baseUrl}/api/research/agent-replays`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: env.startTs,
        endTs: env.endTs,
        warmupBars: 5,
        driverMode: "llm_endpoint",
        triggerMode: "bar_close",
        decisionStrideBars: 5,
        runs: 1,
        compareWithDeterministicBaseline: false,
        llmEndpoint: {
          baseUrl: "https://mock.llm.local/v1",
          model: "mock-model",
          apiKey: "sk-gw-secret-token",
        },
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      }),
    });
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as AgentReplaySessionRecord;
    expect(JSON.stringify(created)).not.toContain("sk-gw-secret-token");

    // Wait for completion via GET /:sessionId
    let polled: AgentReplaySessionRecord = created;
    for (let i = 0; i < 40; i += 1) {
      const getRes = await fetch(`${env.baseUrl}/api/research/agent-replays/${created.sessionId}`, {
        headers,
      });
      expect(getRes.status).toBe(200);
      polled = (await getRes.json()) as AgentReplaySessionRecord;
      if (polled.status === "completed") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(polled.status).toBe("completed");
    expect(JSON.stringify(polled)).not.toContain("sk-gw-secret-token");

    const listRes = await fetch(`${env.baseUrl}/api/research/agent-replays?limit=10`, { headers });
    expect(listRes.status).toBe(200);
    const summaries = (await listRes.json()) as readonly AgentReplaySessionSummary[];
    expect(summaries.some((s) => s.sessionId === created.sessionId)).toBe(true);

    const auditsRes = await fetch(`${env.baseUrl}/api/audit?limit=50`, { headers });
    const audits = (await auditsRes.json()) as readonly AuditRecord[];
    expect(JSON.stringify(audits)).not.toContain("sk-gw-secret-token");
  });

  it("supports external_mcp stepping and cancellation over StreamableHTTP MCP as EXTERNAL_AGENT", async () => {
    const env = await setupAgentReplayGateway();
    const transport = new StreamableHTTPClientTransport(new URL(env.mcpUrl), {
      requestInit: {
        headers: {
          authorization: `Bearer ${env.agentToken}`,
        },
      },
    });
    const client = new Client({ name: "agent-replay-test", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
      await transport.close();
    });

    const createOut = await client.callTool({
      name: "create_agent_replay_session",
      arguments: {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: env.startTs,
        endTs: env.endTs,
        warmupBars: 5,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        anonymize: { enabled: true, aliasSymbol: "ANON-MCP" },
        compareWithDeterministicBaseline: false,
        strategy: {
          entryType: "MARKET",
          rUnitPct: "1",
          fixedStopLossPct: "2",
          takeProfitRR: "2",
        },
      },
    });
    expect(createOut.isError).toBeFalsy();
    const created = parseMcpText(createOut as never) as AgentReplaySessionRecord;
    expect(created.status).toBe("awaiting_decision");
    expect(created.pendingWakeup?.displaySymbol).toBe("ANON-MCP");

    const stepOut = await client.callTool({
      name: "submit_agent_replay_decision",
      arguments: {
        sessionId: created.sessionId,
        action: "OPEN_PLAN",
        direction: "long",
        rationale: "MCP agent open long",
      },
    });
    expect(stepOut.isError).toBeFalsy();
    const stepped = parseMcpText(stepOut as never) as AgentReplaySessionRecord;
    expect(stepped.activeRunTraces.length).toBe(1);

    const listOut = await client.callTool({
      name: "list_agent_replay_sessions",
      arguments: { limit: 10 },
    });
    const list = parseMcpText(listOut as never) as readonly AgentReplaySessionSummary[];
    expect(list.some((s) => s.sessionId === created.sessionId)).toBe(true);

    const getOut = await client.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    const fetched = parseMcpText(getOut as never) as AgentReplaySessionRecord;
    expect(fetched.sessionId).toBe(created.sessionId);

    const cancelOut = await client.callTool({
      name: "cancel_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(cancelOut.isError).toBeFalsy();
    const cancelled = parseMcpText(cancelOut as never) as AgentReplaySessionRecord;
    expect(cancelled.status).toBe("cancelled");
  });

  it("enforces hard sandbox isolation when connecting to /mcp?replaySessionId=<id>", async () => {
    const env = await setupAgentReplayGateway();
    const headers = {
      authorization: `Bearer ${env.humanToken}`,
      "content-type": "application/json",
    };

    const createRes = await fetch(`${env.baseUrl}/api/research/agent-replays`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        startTs: env.startTs,
        endTs: env.endTs,
        warmupBars: 5,
        driverMode: "external_mcp",
        triggerMode: "bar_close",
        decisionStrideBars: 4,
        anonymize: { enabled: true, aliasSymbol: "ANON-LOCKED", normalizePriceBase: "100" },
        compareWithDeterministicBaseline: true,
        strategy: {
          entryType: "MARKET",
          rUnitPct: assertDecimalStr("1"),
          fixedStopLossPct: assertDecimalStr("2"),
          takeProfitRR: assertDecimalStr("2"),
        },
      }),
    });
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as AgentReplaySessionRecord;

    const sandboxUrl = new URL(env.mcpUrl);
    sandboxUrl.searchParams.set("replaySessionId", created.sessionId);
    const transport = new StreamableHTTPClientTransport(sandboxUrl, {
      requestInit: {
        headers: {
          authorization: `Bearer ${env.agentToken}`,
        },
      },
    });
    const client = new Client({ name: "sandbox-mcp-test", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
      await transport.close();
    });

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(
      [...AGENT_REPLAY_SANDBOX_TOOL_NAMES].sort(),
    );

    const getRes = await client.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: created.sessionId },
    });
    expect(getRes.isError).toBeFalsy();
    const text = (getRes as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toContain("ANON-LOCKED");
    expect(text).not.toContain("BTC");
    expect(text).not.toContain("BINANCE");

    // Cross-session access must be denied & audited
    const wrongRes = await client.callTool({
      name: "get_agent_replay_session",
      arguments: { sessionId: "ar-other-session" },
    });
    expect(wrongRes.isError).toBe(true);
    expect((wrongRes as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      "SANDBOX_SCOPE_MISMATCH",
    );

    // Decision submission on scoped session works cleanly
    const stepRes = await client.callTool({
      name: "submit_agent_replay_decision",
      arguments: {
        sessionId: created.sessionId,
        action: "OPEN_PLAN",
        direction: "long",
        rationale: "Sandboxed MCP entry",
      },
    });
    expect(stepRes.isError).toBeFalsy();
    const steppedText = (stepRes as { content: Array<{ text: string }> }).content[0]!.text;
    expect(steppedText).not.toContain("BTC");

    const audits = await env.gateway.listAuditRecords(
      { principal: "HUMAN", actorId: "test" },
      { decision: "DENY", limit: 20 },
    );
    expect(audits.some((a) => a.resource === "research:agent-replay:ar-other-session")).toBe(true);
  });
});
