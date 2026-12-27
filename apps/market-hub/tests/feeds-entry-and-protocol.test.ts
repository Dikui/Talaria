import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  HUB_WS_PATH,
  HubClientFrameSchema,
  HubServerFrameSchema,
  formatBarChannel,
  formatDerivativeChannel,
  formatTickersChannel,
  parseHubChannel,
} from "@talaria/data-foundation/feeds";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "../../..");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("@talaria/data-foundation/feeds subpath and hub protocol", () => {
  it("formats and parses strictly venue-isolated channel identifiers", () => {
    const btcBar = formatBarChannel("BINANCE:BTC-USDT-PERP", "1m");
    expect(btcBar).toBe("bars:BINANCE:BTC-USDT-PERP:1m");
    expect(parseHubChannel(btcBar)).toEqual({
      kind: "bars",
      channel: "bars:BINANCE:BTC-USDT-PERP:1m",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
    });

    const okxDeriv = formatDerivativeChannel("OKX:BTC-USDT-PERP", "funding_rate");
    expect(okxDeriv).toBe("derivatives:OKX:BTC-USDT-PERP:funding_rate");
    expect(parseHubChannel(okxDeriv)).toEqual({
      kind: "derivatives",
      channel: "derivatives:OKX:BTC-USDT-PERP:funding_rate",
      venue: "okx",
      instrumentId: "OKX:BTC-USDT-PERP",
      derivativeKind: "funding_rate",
    });

    const bybitTickers = formatTickersChannel("Bybit");
    expect(bybitTickers).toBe("tickers:bybit");
    expect(parseHubChannel(bybitTickers)).toEqual({
      kind: "tickers",
      channel: "tickers:bybit",
      venue: "bybit",
    });

    expect(parseHubChannel("bars:BTCUSDT:1m")).toBeNull();
    expect(parseHubChannel("bars:BINANCE:BTCUSDT:2m")).toBeNull();
    expect(parseHubChannel("derivatives:OKX:BTC-USDT-SWAP:unknown_kind")).toBeNull();
    expect(parseHubChannel("tickers:")).toBeNull();
    expect(parseHubChannel("tickers:binance/okx")).toBeNull();
    expect(parseHubChannel("random:foo:bar")).toBeNull();
  });

  it("validates HubClientFrame and HubServerFrame schemas", () => {
    expect(
      HubClientFrameSchema.safeParse({
        type: "subscribe",
        channels: ["bars:BINANCE:BTCUSDT:1m", "tickers:okx"],
      }).success,
    ).toBe(true);
    expect(
      HubClientFrameSchema.safeParse({
        type: "resume",
        hubBootId: "boot-123",
        lastSeq: 42,
        channels: ["bars:OKX:BTC-USDT-SWAP:1m"],
      }).success,
    ).toBe(true);
    expect(
      HubClientFrameSchema.safeParse({
        type: "resume",
        hubBootId: "boot-123",
        lastSeq: -1,
        channels: [],
      }).success,
    ).toBe(false);

    const replay = { type: "replay_start", hubBootId: "boot-123", fromSeq: 43, toSeq: 45 };
    expect(HubServerFrameSchema.safeParse(replay)).toEqual({ success: true, data: replay });
    const partial = { ...replay, backfillChannels: [formatBarChannel("OKX:BTC-USDT-PERP", "1m")] };
    expect(HubServerFrameSchema.safeParse(partial)).toEqual({ success: true, data: partial });
    expect(HubServerFrameSchema.safeParse({ ...replay, backfillChannels: [false] }).success).toBe(false);

    expect(
      HubServerFrameSchema.safeParse({
        type: "resume_reset",
        reason: "seq_evicted",
        hubBootId: "boot-456",
        headSeq: 99,
      }).success,
    ).toBe(true);
    expect(
      HubServerFrameSchema.safeParse({
        type: "event",
        seq: 0,
        channel: "bars:BINANCE:BTCUSDT:1m",
        tsAvailable: 1_700_000_000_000,
        payload: { preview: true },
        replayable: false,
      }).success,
    ).toBe(true);
  });

  it("loads @talaria/data-foundation/feeds and starts MarketHubServer without loading DuckDB", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "talaria-hub-noduckdb-"));
    tempDirs.push(tmpDir);

    const feedsDistUrl = pathToFileURL(
      path.join(WORKSPACE_ROOT, "packages/data-foundation/dist/feeds-entry.js"),
    ).href;
    const hubDistUrl = pathToFileURL(
      path.join(WORKSPACE_ROOT, "apps/market-hub/dist/index.js"),
    ).href;

    const script = `
      import { registerHooks } from "node:module";
      const banned = [
        "@duckdb/node-api",
        "@duckdb/node-bindings",
        "duckdb-session",
        "cold-store",
        "hot-store",
        "manifest-store",
        "snapshot-store",
        "viewing-cache-store",
        "download-manager",
        "data-foundation.js",
      ];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          for (const token of banned) {
            if (specifier.includes(token)) {
              throw new Error("Forbidden module loaded: " + specifier);
            }
          }
          return nextResolve(specifier, context);
        },
      });

      const feeds = await import(${JSON.stringify(feedsDistUrl)});
      if (typeof feeds.MultiVenueMarketFeed !== "function" || feeds.HUB_WS_PATH !== ${JSON.stringify(HUB_WS_PATH)}) {
        throw new Error("Expected feeds subpath exports missing");
      }
      const hub = await import(${JSON.stringify(hubDistUrl)});
      const started = await hub.startMarketHubServer({
        port: 0,
        authToken: "secret-no-duckdb",
        dataDir: ${JSON.stringify(tmpDir)},
      });
      const res = await fetch(started.baseUrl + "/api/v1/health", {
        headers: { Authorization: "Bearer secret-no-duckdb" },
      });
      if (res.status !== 200) {
        throw new Error("Expected 200 from health, got " + res.status);
      }
      await started.close();
      console.log("DUCKDB_FREE_OK");
    `;

    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: WORKSPACE_ROOT,
      encoding: "utf8",
    });
    expect(result.status, `stderr: ${result.stderr}\nstdout: ${result.stdout}`).toBe(0);
    expect(result.stdout).toContain("DUCKDB_FREE_OK");
  });
});
