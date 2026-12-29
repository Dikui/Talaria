import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultSubAccountConfig } from "@talaria/core";
import { runDaemonCli } from "../src/cli.js";
import { startTalariaDaemon } from "../src/daemon.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-daemon-livelock-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Daemon live-execution lock & CLI help", () => {
  it("defaults allowLiveTrading to false and blocks live sub-account creation", async () => {
    const daemon = await startTalariaDaemon({
      dataDir: makeTempDir(),
      port: 0,
      demoFixtures: true,
    });
    try {
      await expect(
        daemon.core.executionEngine!.upsertSubAccount(
          createDefaultSubAccountConfig("live-attempt", 1_700_000_000_000, { mode: "live" }),
        ),
      ).rejects.toThrow(/LIVE_TRADING_DISABLED/);
    } finally {
      await daemon.stop();
    }
  });

  it("prints updated multi-venue/Market Hub help text for --live", async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    await runDaemonCli(["--help"]);
    const out = chunks.join("");
    expect(out).not.toContain("Start Binance USDT-M live feed stream");
    expect(out).toContain("multi-venue/Market Hub");
  });
});
