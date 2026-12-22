import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkSkills } from "../../../scripts/check-skills.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CHECK_SKILLS_CLI = path.join(REPO_ROOT, "scripts/check-skills.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix = "talaria-check-skills-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): void {
  const abs = path.join(root, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function seedFixtureWorkspace(root: string): void {
  writeFile(
    root,
    "plugins/indicators/kagi-state/src/index.ts",
    'export const PLUGIN_KAGI_STATE_ID = "indicator.kagi-state" as const;\n',
  );
  writeFile(
    root,
    "plugins/structures/bos-choch/src/index.ts",
    'export const PLUGIN_BOS_CHOCH_ID = "structure.bos-choch" as const;\n',
  );
  writeFile(
    root,
    "plugins/signals/liquidity-sweep/src/index.ts",
    'export const PLUGIN_LIQUIDITY_SWEEP_ID = "signal.liquidity-sweep" as const;\n',
  );
  writeFile(
    root,
    "packages/classic-indicators/src/averages.ts",
    [
      "const simpleMa = fixedAverage('sma', {}, 'SMA', sma);",
      "const rsiSpec: ClassicIndicatorSpec = {",
      "  type: 'rsi',",
      "  title: 'RSI',",
      "  overlay: false,",
      "  inputs: [{ key: 'len', title: 'Length', type: 'int', defval: 14 }],",
      "};",
      "export const averageSpecs: ClassicIndicatorSpec[] = [simpleMa, rsiSpec];",
    ].join("\n"),
  );
  writeFile(
    root,
    "packages/core/src/classic-adapter.ts",
    [
      "export const EXCLUDED_CLASSIC_SPEC_TYPES = new Set<string>([",
      '  "volume",',
      '  "vpvr",',
      '  "correlation-coefficient",',
      '  "correlation-log",',
      "]);",
    ].join("\n"),
  );
  writeFile(
    root,
    "packages/gateway/src/mcp-server.ts",
    [
      "export const MCP_TOOL_NAMES = [",
      '  "get_system_health",',
      '  "get_aggregated_context",',
      "] as const;",
    ].join("\n"),
  );
}

function validSkillMd(name: string, body = "Uses `indicator.kagi-state` and `get_system_health({})`."): string {
  return [
    "---",
    `name: ${name}`,
    "description: >-",
    "  Self-contained fixture skill description for static anti-drift validation.",
    "---",
    "",
    `# ${name}`,
    "",
    body,
    "",
  ].join("\n");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(root: string): void {
  git(root, ["init"]);
  git(root, ["config", "user.email", "talaria-test-noreply@users.noreply.github.com"]);
  git(root, ["config", "user.name", "Talaria Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "initial fixture"]);
}

function runCli(args: string[], cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [CHECK_SKILLS_CLI, ...args], {
    cwd,
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/check-skills.mjs", () => {
  it("passes all repository skills in both working-tree and --git-ref HEAD modes", () => {
    const worktreeReport = checkSkills({ workspaceRoot: REPO_ROOT });
    expect(worktreeReport.checkedSkills).toBe(4);
    expect(worktreeReport.violations).toEqual([]);
    expect(worktreeReport.validPluginCount).toBeGreaterThanOrEqual(120);
    expect(worktreeReport.excludedClassicCount).toBe(4);
    expect(worktreeReport.validMcpToolCount).toBeGreaterThanOrEqual(50);

    const gitReport = checkSkills({ workspaceRoot: REPO_ROOT, gitRef: "HEAD" });
    expect(gitReport.checkedSkills).toBeGreaterThanOrEqual(3);
    expect(gitReport.violations).toEqual([]);
  });

  it("inspects the exact Git object for --git-ref even when the working tree is broken", () => {
    const root = makeTempDir();
    seedFixtureWorkspace(root);
    writeFile(root, "skills/sample-skill/SKILL.md", validSkillMd("sample-skill"));
    initGitRepo(root);
    const commitSha = git(root, ["rev-parse", "HEAD"]);

    // Corrupt working tree after committing.
    writeFile(
      root,
      "skills/sample-skill/SKILL.md",
      validSkillMd("sample-skill", "Bad call `unknown_tool({})` and `indicator.orderbook-liquidity`."),
    );

    const wtReport = checkSkills({ workspaceRoot: root });
    expect(wtReport.violations.some((v) => v.rule === "UNKNOWN_MCP_TOOL")).toBe(true);
    expect(wtReport.violations.some((v) => v.rule === "RETIRED_IDENTIFIER")).toBe(true);

    const refReport = checkSkills({ workspaceRoot: root, gitRef: commitSha });
    expect(refReport.violations).toEqual([]);
  });

  it("blocks retired identifiers and only exempts single lines with a non-empty reason", () => {
    const root = makeTempDir();
    seedFixtureWorkspace(root);
    writeFile(
      root,
      "skills/retired-test/SKILL.md",
      validSkillMd(
        "retired-test",
        [
          "Blocked: `indicator.orderbook-liquidity`",
          "Blocked: `indicator.liquidation-flow`",
          "Blocked: `get_microstructure_state({})`",
          "Exempt: `indicator.orderbook-liquidity` <!-- check-skills:allow-retired: ADR-0013 migration history -->",
          "Invalid empty reason: `get_microstructure_state({})` <!-- check-skills:allow-retired:   -->",
          "Invalid missing reason: `indicator.liquidation-flow` <!-- check-skills:allow-retired -->",
        ].join("\n"),
      ),
    );

    const report = checkSkills({ workspaceRoot: root });
    const retiredViolations = report.violations.filter((v) => v.rule === "RETIRED_IDENTIFIER");
    expect(retiredViolations).toHaveLength(5);
    expect(retiredViolations.some((v) => v.line === 12)).toBe(false); // Exempt line allowed
    expect(retiredViolations.find((v) => v.line === 13)?.message).toContain("non-empty reason");
    expect(retiredViolations.find((v) => v.line === 14)?.message).toContain("non-empty reason");
    // Exempted retired identifier must not trigger a secondary UNKNOWN_* violation.
    expect(report.violations.some((v) => v.line === 12)).toBe(false);
  });

  it("rejects unknown prefixed plugins, excluded classic indicators, and unknown MCP tools while allowing valid classic studies", () => {
    const root = makeTempDir();
    seedFixtureWorkspace(root);
    writeFile(
      root,
      "skills/contract-test/SKILL.md",
      validSkillMd(
        "contract-test",
        [
          "Valid: `classic.sma`, `classic.rsi`, `indicator.kagi-state`, `structure.bos-choch`, `signal.liquidity-sweep`",
          "Valid tool: `get_system_health({ status: 'active' })`",
          "Unknown plugins: `indicator.nonexistent`, `structure.fake`, `signal.fake`",
          "Excluded classics: `classic.volume`, `classic.vpvr`, `classic.correlation-coefficient`, `classic.correlation-log`",
          "Unknown tool: `nonexistent_mcp_tool({})`",
        ].join("\n"),
      ),
    );

    const report = checkSkills({ workspaceRoot: root });
    const unknownPlugins = report.violations.filter((v) => v.rule === "UNKNOWN_PLUGIN_ID");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("indicator.nonexistent");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("structure.fake");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("signal.fake");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("classic.volume");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("classic.vpvr");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("classic.correlation-coefficient");
    expect(unknownPlugins.map((v) => v.message).join("\n")).toContain("classic.correlation-log");
    expect(unknownPlugins).toHaveLength(7);

    const unknownTools = report.violations.filter((v) => v.rule === "UNKNOWN_MCP_TOOL");
    expect(unknownTools).toHaveLength(1);
    expect(unknownTools[0]?.message).toContain("nonexistent_mcp_tool");
  });

  it("rejects invalid frontmatter (hyphens, length > 64, mismatch, empty/long description, duplicate name)", () => {
    const cases: Array<{ dir: string; name: string; desc: string }> = [
      { dir: "-leading", name: "-leading", desc: "ok" },
      { dir: "trailing-", name: "trailing-", desc: "ok" },
      { dir: "double--hyphen", name: "double--hyphen", desc: "ok" },
      { dir: "a".repeat(65), name: "a".repeat(65), desc: "ok" },
      { dir: "mismatch-dir", name: "other-name", desc: "ok" },
      { dir: "empty-desc", name: "empty-desc", desc: "" },
      { dir: "long-desc", name: "long-desc", desc: "d".repeat(1025) },
    ];

    for (const tc of cases) {
      const root = makeTempDir();
      seedFixtureWorkspace(root);
      writeFile(
        root,
        `skills/${tc.dir}/SKILL.md`,
        `---\nname: ${tc.name}\ndescription: ${tc.desc}\n---\n\n# Test\n`,
      );
      const report = checkSkills({ workspaceRoot: root });
      expect(
        report.violations.some((v) => v.rule === "INVALID_FRONTMATTER"),
        `Expected INVALID_FRONTMATTER for ${tc.dir}`,
      ).toBe(true);
    }

    const dupRoot = makeTempDir();
    seedFixtureWorkspace(dupRoot);
    writeFile(dupRoot, "skills/alpha/SKILL.md", validSkillMd("alpha"));
    writeFile(dupRoot, "skills/beta/SKILL.md", validSkillMd("alpha"));
    const dupReport = checkSkills({ workspaceRoot: dupRoot });
    expect(dupReport.violations.some((v) => v.rule === "DUPLICATE_SKILL_NAME")).toBe(true);
  });

  it("blocks skills/_shared, ../ cross-skill refs, and broken relative links while permitting valid local references", () => {
    const root = makeTempDir();
    seedFixtureWorkspace(root);
    writeFile(root, "skills/_shared/common.md", "# Forbidden shared\n");
    writeFile(root, "skills/good-skill/references/ok.md", "# OK\n");
    writeFile(
      root,
      "skills/good-skill/SKILL.md",
      validSkillMd(
        "good-skill",
        [
          "Valid local link: [Reference](./references/ok.md)",
          "Broken local link: [Missing](./references/missing.md)",
          "Cross skill link: [Other](../other/SKILL.md)",
          "Plain cross ref: see `../_shared/common.md`",
        ].join("\n"),
      ),
    );

    const report = checkSkills({ workspaceRoot: root });
    expect(report.violations.some((v) => v.rule === "FORBIDDEN_SHARED_DIR")).toBe(true);
    expect(report.violations.some((v) => v.rule === "BROKEN_RELATIVE_LINK" && v.message.includes("missing.md"))).toBe(true);
    expect(report.violations.filter((v) => v.rule === "FORBIDDEN_CROSS_SKILL_REF")).toHaveLength(2);
    expect(report.violations.some((v) => v.message.includes("ok.md"))).toBe(false);
  });

  it("emits non-blocking semantic reminder (exit 0) when contract paths change without skills/", () => {
    const root = makeTempDir();
    seedFixtureWorkspace(root);
    writeFile(root, "skills/sample-skill/SKILL.md", validSkillMd("sample-skill"));
    initGitRepo(root);
    const baseSha = git(root, ["rev-parse", "HEAD"]);

    // Commit touching mcp-server.ts without skills/
    writeFile(
      root,
      "packages/gateway/src/mcp-server.ts",
      [
        "export const MCP_TOOL_NAMES = [",
        '  "get_system_health",',
        '  "get_aggregated_context",',
        '  "list_plugins",',
        "] as const;",
      ].join("\n"),
    );
    git(root, ["add", "packages/gateway/src/mcp-server.ts"]);
    git(root, ["commit", "-m", "update mcp tools"]);
    const contractSha = git(root, ["rev-parse", "HEAD"]);

    const rangeRemind = runCli(["--root", root, "--remind-range", `${baseSha}..${contractSha}`]);
    expect(rangeRemind.status).toBe(0);
    expect(rangeRemind.stderr).toContain("packages/gateway/src/mcp-server.ts");

    const commitRemind = runCli(["--root", root, "--remind-commit", contractSha]);
    expect(commitRemind.status).toBe(0);
    expect(commitRemind.stderr).toContain("packages/gateway/src/mcp-server.ts");

    // Commit touching both mcp-server.ts and skills/ should stay silent.
    writeFile(
      root,
      "packages/gateway/src/mcp-server.ts",
      [
        "export const MCP_TOOL_NAMES = [",
        '  "get_system_health",',
        '  "get_aggregated_context",',
        '  "list_plugins",',
        '  "list_instruments",',
        "] as const;",
      ].join("\n"),
    );
    writeFile(root, "skills/sample-skill/SKILL.md", validSkillMd("sample-skill", "Updated `list_instruments({})`."));
    git(root, ["add", "packages/gateway/src/mcp-server.ts", "skills/sample-skill/SKILL.md"]);
    git(root, ["commit", "-m", "update both"]);
    const bothSha = git(root, ["rev-parse", "HEAD"]);

    const silentRemind = runCli(["--root", root, "--remind-range", `${contractSha}..${bothSha}`]);
    expect(silentRemind.status).toBe(0);
    expect(silentRemind.stderr).toBe("");
  });
});
