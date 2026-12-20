import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DuckDbSession } from "../src/duckdb-session.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-duck-test-"));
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

describe("DuckDbSession resilient temp directory", () => {
  it("creates nested tempRootDir, executes queries, and removes tempDir on close", async () => {
    const base = makeTempDir();
    const nestedRoot = path.join(base, "runtime", "duckdb-tmp");
    const session = new DuckDbSession({ tempRootDir: nestedRoot });

    const value = await session.withConnection(async (conn) => {
      const reader = await conn.runAndReadAll("SELECT 42 AS answer");
      const rows = reader.getRowObjectsJson() as Array<{ answer: number | string }>;
      return Number(rows[0]?.answer);
    });
    expect(value).toBe(42);

    const activeDir = session.getTempDir();
    expect(activeDir).not.toBeNull();
    expect(activeDir!.startsWith(path.resolve(nestedRoot))).toBe(true);
    expect(existsSync(activeDir!)).toBe(true);

    session.close();
    // Wait briefly for async closeSync + rmSync cleanup
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(activeDir!)).toBe(false);
  });

  it("falls back to os.tmpdir() when preferred tempRootDir is not writable as a directory", async () => {
    const base = makeTempDir();
    const blockingFile = path.join(base, "not-a-directory");
    writeFileSync(blockingFile, "occupied");

    const session = new DuckDbSession({ tempRootDir: blockingFile });
    const value = await session.withConnection(async (conn) => {
      const reader = await conn.runAndReadAll("SELECT 7 AS answer");
      const rows = reader.getRowObjectsJson() as Array<{ answer: number | string }>;
      return Number(rows[0]?.answer);
    });
    expect(value).toBe(7);

    const activeDir = session.getTempDir();
    expect(activeDir).not.toBeNull();
    expect(activeDir!.startsWith(path.resolve(blockingFile))).toBe(false);
    expect(existsSync(activeDir!)).toBe(true);
    session.close();
  });

  it("self-heals if active tempDir is deleted externally mid-session", async () => {
    const base = makeTempDir();
    const nestedRoot = path.join(base, "runtime", "duckdb-tmp");
    const session = new DuckDbSession({ tempRootDir: nestedRoot });

    await session.withConnection(async (conn) => {
      await conn.run("SELECT 1");
    });
    const activeDir = session.getTempDir()!;
    expect(existsSync(activeDir)).toBe(true);

    rmSync(activeDir, { recursive: true, force: true });
    expect(existsSync(activeDir)).toBe(false);

    const value = await session.withConnection(async (conn) => {
      const reader = await conn.runAndReadAll("SELECT 99 AS answer");
      const rows = reader.getRowObjectsJson() as Array<{ answer: number | string }>;
      return Number(rows[0]?.answer);
    });
    expect(value).toBe(99);
    expect(existsSync(session.getTempDir()!)).toBe(true);
    session.close();
  });

  it("retries once on a fresh tempDir when a mid-query temp-directory ENOENT error occurs", async () => {
    const base = makeTempDir();
    const nestedRoot = path.join(base, "runtime", "duckdb-tmp");
    const session = new DuckDbSession({ tempRootDir: nestedRoot });

    let calls = 0;
    let firstTempDir: string | null = null;
    const value = await session.withConnection(async (conn) => {
      calls += 1;
      if (calls === 1) {
        firstTempDir = session.getTempDir();
        rmSync(firstTempDir!, { recursive: true, force: true });
        throw new Error(`IO Error: Cannot open temp_directory file ${firstTempDir}/duckdb.tmp: ENOENT`);
      }
      const reader = await conn.runAndReadAll("SELECT 123 AS answer");
      const rows = reader.getRowObjectsJson() as Array<{ answer: number | string }>;
      return Number(rows[0]?.answer);
    });

    expect(calls).toBe(2);
    expect(value).toBe(123);
    expect(firstTempDir).not.toBeNull();
    expect(session.getTempDir()).not.toBe(firstTempDir);
    expect(existsSync(session.getTempDir()!)).toBe(true);
    session.close();
  });
});
