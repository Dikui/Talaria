/**
 * Spec tests for offline CLI (`talaria-research` scan & audit subcommands).
 * Provenance: Ticket 05, docs/architecture.md §4.4.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type BarRecord } from "@talaria/types";
import { TalariaDataFoundation } from "@talaria/data-foundation";
import { runResearchCli } from "../src/cli.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-research-cli-"));
  tempDirs.push(dir);
  return dir;
}

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 900_000;

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
): BarRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + STEP_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("50"),
    isClosed: true,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Offline Research CLI (scan & audit)", () => {
  it("runs `scan` subcommand and writes structured JSON report to stdout without creating core_state.sqlite or gateway.sqlite", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const bars = [
      makeBar(0, "100", "102", "99", "101"),
      makeBar(1, "101", "108", "100", "107"),
      makeBar(2, "107", "110", "105", "109"), // bullish FVG [102, 105]
      makeBar(3, "109", "112", "103", "106"), // touches FVG
      makeBar(4, "106", "114", "105", "113"), // bounces up
    ];
    for (const b of bars) {
      await writer.ingestBar(b);
    }
    await writer.close();

    let out = "";
    let err = "";
    const code = await runResearchCli(
      [
        "scan",
        "--data-dir",
        dataDir,
        "--plugins-dir",
        pluginsDir,
        "--instrument",
        "BTC-USDT-PERP",
        "--timeframe",
        "15m",
        "--from",
        String(bars[0]!.tsEvent),
        "--to",
        String(bars[4]!.tsEvent),
        "--horizon-bars",
        "2",
        "--plugins",
        "structure.fvg",
      ],
      {
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          err += chunk;
        },
      },
    );

    expect(err).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      instrumentId: string;
      barsScanned: number;
      horizonBars: number;
      hits: Array<{ key: string; touched: boolean; bounced: boolean }>;
    };
    expect(parsed.instrumentId).toBe("BTC-USDT-PERP");
    expect(parsed.barsScanned).toBe(5);
    expect(parsed.horizonBars).toBe(2);
    expect(parsed.hits.length).toBe(1);
    expect(parsed.hits[0]!.touched).toBe(true);
    expect(parsed.hits[0]!.bounced).toBe(true);
    expect(existsSync(path.join(dataDir, "core_state.sqlite"))).toBe(false);
    expect(existsSync(path.join(dataDir, "gateway.sqlite"))).toBe(false);
  });

  it("runs `audit` subcommand with --cutoffs and outputs LookAheadAuditReport JSON, and prints usage/errors cleanly", async () => {
    const dataDir = makeTempDir();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");

    const writer = new TalariaDataFoundation({ dataDir, flushThreshold: 100 });
    const bars = [
      makeBar(0, "100", "102", "99", "101"),
      makeBar(1, "101", "104", "100", "103"),
      makeBar(2, "103", "106", "102", "105"),
    ];
    for (const b of bars) {
      await writer.ingestBar(b);
    }
    await writer.close();

    let out = "";
    let err = "";
    const code = await runResearchCli(
      [
        "audit",
        "--data-dir",
        dataDir,
        "--plugins-dir",
        pluginsDir,
        "--instrument",
        "BTC-USDT-PERP",
        "--timeframe",
        "15m",
        "--cutoffs",
        `${bars[0]!.tsAvailable},${bars[2]!.tsAvailable}`,
      ],
      {
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          err += chunk;
        },
      },
    );

    expect(err).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      passed: boolean;
      checkedCutoffs: number[];
      mismatches: unknown[];
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.checkedCutoffs).toEqual([bars[0]!.tsAvailable, bars[2]!.tsAvailable]);
    expect(parsed.mismatches).toEqual([]);

    // Invalid subcommand writes to stderr and returns exit code 1
    let badOut = "";
    let badErr = "";
    const badCode = await runResearchCli(["unknown-cmd"], {
      stdout: (chunk) => {
        badOut += chunk;
      },
      stderr: (chunk) => {
        badErr += chunk;
      },
    });
    expect(badCode).toBe(1);
    expect(badErr).toContain("Unknown subcommand");
    expect(badOut).toBe("");
  });
});
