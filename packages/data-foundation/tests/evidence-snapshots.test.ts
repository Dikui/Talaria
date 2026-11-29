/**
 * Spec tests for the single EvidenceSnapshot path (`freezeEvidenceSnapshot` & `getEvidenceSnapshot`).
 * Provenance: Ticket 02, GLOSSARY.md, docs/architecture.md §4.1, ADR-0003.
 * Scale: medium | Kind: spec
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr } from "@talaria/types";
import { TalariaDataFoundation } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "talaria-df-snap-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("EvidenceSnapshot single freeze & integrity verification (Seam 5)", () => {
  it("freezes immutable Parquet snapshot from queryPit and verifies readback", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const t1 = 1_700_000_900_000;
    const cutoff = t1 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 1_000,
    });

    await foundation.ingestBar({
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + 900_000,
      open: assertDecimalStr("2000.12"),
      high: assertDecimalStr("2010.55"),
      low: assertDecimalStr("1995.01"),
      close: assertDecimalStr("2005.34"),
      volume: assertDecimalStr("150.25"),
      quoteVolume: assertDecimalStr("301254.125"),
      isClosed: true,
    });
    await foundation.ingestBar({
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m",
      tsEvent: t1,
      tsAvailable: cutoff,
      open: assertDecimalStr("2005.34"),
      high: assertDecimalStr("2020.00"),
      low: assertDecimalStr("2004.10"),
      close: assertDecimalStr("2018.75"),
      volume: assertDecimalStr("220.5"),
      isClosed: true,
    });
    await foundation.ingestDerivative({
      instrumentId: "ETH-USDT-PERP",
      kind: "funding_rate",
      tsEvent: t0,
      tsAvailable: t0 + 5_000,
      value: assertDecimalStr("0.000125"),
      nextFundingTs: t0 + 28_800_000,
    });

    const queryOptions = {
      instrumentId: "ETH-USDT-PERP",
      timeframe: "15m" as const,
      cutoffTs: cutoff,
      limitBars: 10,
      includeDerivatives: true,
    };

    const expectedView = await foundation.queryPit(queryOptions);
    const frozen = await foundation.freezeEvidenceSnapshot(queryOptions, "ALERT_TRIGGER");

    expect(frozen.instrumentId).toBe("ETH-USDT-PERP");
    expect(frozen.reason).toBe("ALERT_TRIGGER");
    expect(frozen.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(frozen.barCount).toBe(2);
    expect(frozen.derivativeCount).toBe(1);
    expect(frozen.parquetPath).toBeDefined();
    expect(existsSync(frozen.parquetPath!)).toBe(true);
    expect(frozen.view).toEqual(expectedView);

    const loaded = await foundation.getEvidenceSnapshot(frozen.snapshotId);
    expect(loaded).not.toBeNull();
    expect(loaded?.sha256).toBe(frozen.sha256);
    expect(loaded?.view).toEqual(expectedView);

    expect(await foundation.getEvidenceSnapshot("non-existent-snap")).toBeNull();

    await foundation.close();
  });

  it("detects Parquet corruption or deletion on getEvidenceSnapshot readback", async () => {
    const dataDir = makeTempDataDir();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 900_000;

    const foundation = new TalariaDataFoundation({
      dataDir,
      now: () => cutoff + 500,
    });

    await foundation.ingestBar({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: cutoff,
      open: assertDecimalStr("50000"),
      high: assertDecimalStr("50100"),
      low: assertDecimalStr("49900"),
      close: assertDecimalStr("50050.5"),
      volume: assertDecimalStr("10.5"),
      isClosed: true,
    });

    const frozen = await foundation.freezeEvidenceSnapshot(
      {
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
        cutoffTs: cutoff,
        limitBars: 5,
        includeDerivatives: false,
      },
      "AGENT_PROPOSAL",
    );

    // Corrupt Parquet file
    const originalBytes = readFileSync(frozen.parquetPath!);
    const corrupted = Buffer.from(originalBytes);
    corrupted[0] = (corrupted[0]! + 1) % 256;
    writeFileSync(frozen.parquetPath!, corrupted);

    await expect(foundation.getEvidenceSnapshot(frozen.snapshotId)).rejects.toThrow(
      /integrity mismatch/i,
    );

    // Delete Parquet file
    unlinkSync(frozen.parquetPath!);
    await expect(foundation.getEvidenceSnapshot(frozen.snapshotId)).rejects.toThrow(
      /Parquet file missing/i,
    );

    await foundation.close();
  });
});
