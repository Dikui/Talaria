#!/usr/bin/env node
/**
 * Tier-A zero-build static anti-drift gate for Talaria skills (ADR-0014).
 * Supports both working-tree inspection (--root <dir>) and Git object inspection (--git-ref <sha>),
 * plus non-blocking semantic change reminders (--remind-range / --remind-commit).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RETIRED_IDS = Object.freeze({
  "indicator.orderbook-liquidity": "ADR-0013",
  "indicator.liquidation-flow": "ADR-0013",
  get_microstructure_state: "ADR-0013",
});

export const CONTRACT_REMINDER_PATHS = Object.freeze([
  "plugins/",
  "packages/types/",
  "packages/core/src/classic-adapter.ts",
  "packages/gateway/src/mcp-server.ts",
  "packages/gateway/src/mcp-resources-prompts.ts",
  "packages/gateway/src/agent-context-service.ts",
  "packages/gateway/src/permission-gateway.ts",
  "docs/adr/",
]);

const SKILL_NAME_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const PLUGIN_ID_IN_BACKTICK_REGEX =
  /(?<![A-Za-z0-9_.-])((?:indicator|structure|signal|classic)\.[a-z0-9-]+)(?![A-Za-z0-9_.-])/g;
const MCP_TOOL_CALL_IN_BACKTICK_REGEX =
  /(?<![A-Za-z0-9_.])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*\(/g;
const ALLOW_RETIRED_COMMENT_REGEX = /<!--\s*check-skills:allow-retired(?::([\s\S]*?))?\s*-->/;
const MARKDOWN_LINK_REGEX = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const EXTERNAL_URL_SCHEME_REGEX = /^(?:https?:|mailto:|talaria:|data:)/i;
const SOURCE_EXT_REGEX = /\.(?:ts|mts|js|mjs)$/;

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createWorktreeReader(workspaceRoot) {
  const rootAbs = path.resolve(workspaceRoot);
  const allFilesCache = { loaded: false, files: [] };

  const walk = (dirAbs, out) => {
    if (!existsSync(dirAbs)) return;
    for (const entry of readdirSync(dirAbs)) {
      if (entry === ".git" || entry === "node_modules" || entry === "dist") continue;
      const abs = path.join(dirAbs, entry);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, out);
      } else if (st.isFile()) {
        out.push(toPosix(path.relative(rootAbs, abs)));
      }
    }
  };

  return {
    listFiles() {
      if (!allFilesCache.loaded) {
        const files = [];
        walk(rootAbs, files);
        allFilesCache.files = files.sort();
        allFilesCache.loaded = true;
      }
      return allFilesCache.files;
    },
    exists(relPosix) {
      const normalized = path.posix.normalize(relPosix);
      if (normalized.startsWith("..") || path.isAbsolute(normalized)) return false;
      const abs = path.join(rootAbs, normalized);
      try {
        return statSync(abs).isFile();
      } catch {
        return false;
      }
    },
    readText(relPosix) {
      const normalized = path.posix.normalize(relPosix);
      if (normalized.startsWith("..") || path.isAbsolute(normalized)) return null;
      const abs = path.join(rootAbs, normalized);
      try {
        if (!statSync(abs).isFile()) return null;
        return readFileSync(abs, "utf8");
      } catch {
        return null;
      }
    },
    hasDirectory(relPosix) {
      const normalized = path.posix.normalize(relPosix).replace(/\/+$/, "");
      if (normalized.startsWith("..") || path.isAbsolute(normalized)) return false;
      const abs = path.join(rootAbs, normalized);
      try {
        return statSync(abs).isDirectory();
      } catch {
        return false;
      }
    },
  };
}

function createGitRefReader(workspaceRoot, gitRef) {
  const rootAbs = path.resolve(workspaceRoot);
  const rawList = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", gitRef], {
    cwd: rootAbs,
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
  });
  const files = rawList
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .sort();
  const fileSet = new Set(files);

  return {
    listFiles() {
      return files;
    },
    exists(relPosix) {
      const normalized = path.posix.normalize(relPosix);
      return fileSet.has(normalized);
    },
    readText(relPosix) {
      const normalized = path.posix.normalize(relPosix);
      if (!fileSet.has(normalized)) return null;
      return execFileSync("git", ["show", `${gitRef}:${normalized}`], {
        cwd: rootAbs,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
    },
    hasDirectory(relPosix) {
      const prefix = `${path.posix.normalize(relPosix).replace(/\/+$/, "")}/`;
      return files.some((f) => f.startsWith(prefix));
    },
  };
}

function extractBuiltinPluginIds(reader) {
  const ids = new Set();
  const files = reader.listFiles();
  const regex =
    /\bPLUGIN_[A-Z0-9_]+_ID\s*=\s*["']((?:indicator|structure|signal)\.[a-z0-9-]+)["']/g;
  for (const rel of files) {
    if (!rel.startsWith("plugins/")) continue;
    if (!rel.includes("/src/")) continue;
    if (!SOURCE_EXT_REGEX.test(rel)) continue;
    const text = reader.readText(rel);
    if (!text) continue;
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (match[1]) ids.add(match[1]);
    }
  }
  return ids;
}

function extractExcludedClassicTypes(reader) {
  const excluded = new Set();
  const text = reader.readText("packages/core/src/classic-adapter.ts");
  if (!text) return excluded;
  const setMatch = text.match(
    /export\s+const\s+EXCLUDED_CLASSIC_SPEC_TYPES\s*=\s*new\s+Set(?:<[^>]+>)?\s*\(\s*\[([\s\S]*?)\]\s*\)/,
  );
  if (!setMatch || !setMatch[1]) return excluded;
  const itemRegex = /["']([a-z0-9-]+)["']/g;
  let match;
  while ((match = itemRegex.exec(setMatch[1])) !== null) {
    if (match[1]) excluded.add(match[1]);
  }
  return excluded;
}

function extractClassicSpecTypes(reader) {
  const types = new Set();
  const files = reader
    .listFiles()
    .filter(
      (f) =>
        f.startsWith("packages/classic-indicators/src/") &&
        f.endsWith(".ts") &&
        f !== "packages/classic-indicators/src/index.ts",
    );

  const directSpecRegex =
    /:\s*ClassicIndicatorSpec\s*=\s*\{[\s\S]*?\btype\s*:\s*["']([a-z0-9-]+)["']/g;

  for (const rel of files) {
    const text = reader.readText(rel);
    if (!text) continue;

    // 1. Parse exported *Specs arrays (covers both object literals and factory calls).
    const arrayRegex =
      /export\s+const\s+\w+Specs\s*:\s*ClassicIndicatorSpec\[\]\s*=\s*\[([\s\S]*?)\];/g;
    let arrMatch;
    while ((arrMatch = arrayRegex.exec(text)) !== null) {
      const body = arrMatch[1] ?? "";
      const varNames = body
        .split(",")
        .map((item) => item.trim())
        .filter((item) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item));

      for (const varName of varNames) {
        const escaped = escapeRegExp(varName);
        const objRe = new RegExp(
          `(?:const|export\\s+const)\\s+${escaped}\\s*:\\s*ClassicIndicatorSpec\\s*=\\s*\\{[\\s\\S]*?\\btype\\s*:\\s*["']([a-z0-9-]+)["']`,
        );
        const objMatch = text.match(objRe);
        if (objMatch && objMatch[1]) {
          types.add(objMatch[1]);
          continue;
        }
        const factoryRe = new RegExp(
          `(?:const|export\\s+const)\\s+${escaped}\\s*=\\s*[A-Za-z_$][A-Za-z0-9_$]*\\s*\\(\\s*["']([a-z0-9-]+)["']`,
        );
        const factoryMatch = text.match(factoryRe);
        if (factoryMatch && factoryMatch[1]) {
          types.add(factoryMatch[1]);
        }
      }
    }

    // 2. Also match direct ClassicIndicatorSpec object declarations for minimal fixtures.
    directSpecRegex.lastIndex = 0;
    let directMatch;
    while ((directMatch = directSpecRegex.exec(text)) !== null) {
      if (directMatch[1]) types.add(directMatch[1]);
    }
  }

  return types;
}

function extractMcpToolNames(reader) {
  const tools = new Set();
  const text = reader.readText("packages/gateway/src/mcp-server.ts");
  if (!text) return tools;
  const arrMatch = text.match(
    /export\s+const\s+MCP_TOOL_NAMES\s*=\s*\[([\s\S]*?)\]\s*as\s+const/,
  );
  if (!arrMatch || !arrMatch[1]) return tools;
  const itemRegex = /["']([a-z0-9_]+)["']/g;
  let match;
  while ((match = itemRegex.exec(arrMatch[1])) !== null) {
    if (match[1]) tools.add(match[1]);
  }
  return tools;
}

function unquoteScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function foldBlockScalar(indicator, rawLines) {
  const lines = [...rawLines];
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) return "";

  const nonEmptyIndents = lines
    .filter((l) => l.trim().length > 0)
    .map((l) => l.match(/^ */)?.[0].length ?? 0);
  const baseIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
  const stripped = lines.map((l) => (l.length >= baseIndent ? l.slice(baseIndent) : ""));

  if (indicator.startsWith("|")) {
    return stripped.join("\n").trim();
  }

  // Folded scalar (> / >- / >+)
  const paragraphs = [];
  let current = [];
  for (const line of stripped) {
    if (line.trim() === "") {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
      paragraphs.push("");
    } else {
      current.push(line.trim());
    }
  }
  if (current.length > 0) {
    paragraphs.push(current.join(" "));
  }
  return paragraphs.join("\n").trim();
}

function parseFrontmatter(content) {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return { ok: false, error: "Missing opening YAML frontmatter delimiter '---'", bodyStartLine: 1 };
  }
  let closingIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx === -1) {
    return { ok: false, error: "Missing closing YAML frontmatter delimiter '---'", bodyStartLine: 1 };
  }

  const fields = {};
  const fmLines = lines.slice(1, closingIdx);
  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) {
      i += 1;
      continue;
    }
    const key = keyMatch[1];
    const rest = keyMatch[2] ?? "";
    if (/^[>|][+-]?$/.test(rest.trim())) {
      const indicator = rest.trim();
      const blockLines = [];
      i += 1;
      while (i < fmLines.length) {
        const nextLine = fmLines[i] ?? "";
        if (nextLine.trim() === "" || /^[ \t]/.test(nextLine)) {
          blockLines.push(nextLine);
          i += 1;
        } else {
          break;
        }
      }
      fields[key] = foldBlockScalar(indicator, blockLines);
      continue;
    }
    if (rest.trim() === "") {
      // Nested mapping (e.g. `metadata:`) or empty value
      const nestedLines = [];
      i += 1;
      while (i < fmLines.length) {
        const nextLine = fmLines[i] ?? "";
        if (nextLine.trim() === "" || /^[ \t]/.test(nextLine)) {
          nestedLines.push(nextLine);
          i += 1;
        } else {
          break;
        }
      }
      fields[key] = nestedLines.some((l) => l.trim().length > 0) ? nestedLines.join("\n") : "";
      continue;
    }
    fields[key] = unquoteScalar(rest);
    i += 1;
  }

  return {
    ok: true,
    fields,
    bodyStartLine: closingIdx + 2, // 1-based line number after closing `---`
    closingLineIndex: closingIdx,
  };
}

function stripLinkSuffix(target) {
  const withoutHash = target.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  let cleaned = withoutQuery;
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw path when percent-encoding is literal.
  }
  return cleaned;
}

function hasAllowedRetiredComment(line) {
  const match = line.match(ALLOW_RETIRED_COMMENT_REGEX);
  if (!match) return { present: false, valid: false };
  const reason = (match[1] ?? "").trim();
  return { present: true, valid: reason.length > 0 };
}

function discoverSkillDirs(reader) {
  const dirs = new Set();
  for (const rel of reader.listFiles()) {
    if (!rel.startsWith("skills/")) continue;
    const rest = rel.slice("skills/".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) continue; // Ignore top-level files like skills/README.md
    dirs.add(rest.slice(0, slashIdx));
  }
  return [...dirs].sort();
}

export function checkSkills(options = {}) {
  const workspaceRoot = options.workspaceRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const reader = options.gitRef
    ? createGitRefReader(workspaceRoot, options.gitRef)
    : createWorktreeReader(workspaceRoot);

  const violations = [];
  const builtinIds = extractBuiltinPluginIds(reader);
  const classicTypes = extractClassicSpecTypes(reader);
  const excludedClassicTypes = extractExcludedClassicTypes(reader);
  const validMcpTools = extractMcpToolNames(reader);

  const validPluginIds = new Set(builtinIds);
  const excludedClassicIds = new Set();
  for (const type of classicTypes) {
    if (excludedClassicTypes.has(type)) {
      excludedClassicIds.add(`classic.${type}`);
    } else {
      validPluginIds.add(`classic.${type}`);
    }
  }
  for (const type of excludedClassicTypes) {
    excludedClassicIds.add(`classic.${type}`);
  }

  const skillDirs = discoverSkillDirs(reader);
  if (reader.hasDirectory("skills/_shared") && !skillDirs.includes("_shared")) {
    skillDirs.push("_shared");
    skillDirs.sort();
  }

  const seenNames = new Map();
  let checkedSkills = 0;
  let checkedFiles = 0;

  for (const slug of skillDirs) {
    if (slug === "_shared") {
      violations.push({
        rule: "FORBIDDEN_SHARED_DIR",
        file: "skills/_shared",
        line: 1,
        message: "Shared sibling directory 'skills/_shared' is forbidden (ADR-0014); keep every skill self-contained.",
      });
      continue;
    }

    const skillDirRel = `skills/${slug}`;
    const skillMdRel = `${skillDirRel}/SKILL.md`;
    if (!reader.exists(skillMdRel)) {
      violations.push({
        rule: "MISSING_SKILL_MD",
        file: skillDirRel,
        line: 1,
        message: `Skill directory '${skillDirRel}' is missing required SKILL.md.`,
      });
      continue;
    }

    checkedSkills += 1;
    const skillMdContent = reader.readText(skillMdRel) ?? "";
    const fm = parseFrontmatter(skillMdContent);
    let fmClosingIdx = -1;

    if (!fm.ok) {
      violations.push({
        rule: "INVALID_FRONTMATTER",
        file: skillMdRel,
        line: 1,
        message: fm.error,
      });
    } else {
      fmClosingIdx = fm.closingLineIndex;
      const nameVal = typeof fm.fields.name === "string" ? fm.fields.name.trim() : "";
      const descVal = typeof fm.fields.description === "string" ? fm.fields.description.trim() : "";

      if (nameVal.length === 0) {
        violations.push({
          rule: "INVALID_FRONTMATTER",
          file: skillMdRel,
          line: 2,
          message: "Frontmatter field 'name' must be non-empty.",
        });
      } else {
        if (nameVal !== slug) {
          violations.push({
            rule: "INVALID_FRONTMATTER",
            file: skillMdRel,
            line: 2,
            message: `Frontmatter 'name' ('${nameVal}') must match directory name ('${slug}').`,
          });
        }
        if (nameVal.length > MAX_SKILL_NAME_LENGTH) {
          violations.push({
            rule: "INVALID_FRONTMATTER",
            file: skillMdRel,
            line: 2,
            message: `Frontmatter 'name' exceeds ${MAX_SKILL_NAME_LENGTH} characters (got ${nameVal.length}).`,
          });
        }
        if (!SKILL_NAME_REGEX.test(nameVal)) {
          violations.push({
            rule: "INVALID_FRONTMATTER",
            file: skillMdRel,
            line: 2,
            message: `Frontmatter 'name' ('${nameVal}') must contain only lowercase letters, digits, and single hyphens (no leading, trailing, or consecutive hyphens).`,
          });
        }
        const prev = seenNames.get(nameVal);
        if (prev) {
          violations.push({
            rule: "DUPLICATE_SKILL_NAME",
            file: skillMdRel,
            line: 2,
            message: `Duplicate skill name '${nameVal}' already declared in '${prev}'.`,
          });
        } else {
          seenNames.set(nameVal, skillMdRel);
        }
      }

      if (descVal.length === 0) {
        violations.push({
          rule: "INVALID_FRONTMATTER",
          file: skillMdRel,
          line: 3,
          message: "Frontmatter field 'description' must be non-empty.",
        });
      } else if (descVal.length > MAX_SKILL_DESCRIPTION_LENGTH) {
        violations.push({
          rule: "INVALID_FRONTMATTER",
          file: skillMdRel,
          line: 3,
          message: `Frontmatter 'description' exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters (got ${descVal.length}).`,
        });
      }
    }

    // Check all markdown files inside skills/<slug>/
    const mdFiles = reader
      .listFiles()
      .filter((rel) => rel.startsWith(`${skillDirRel}/`) && rel.endsWith(".md"));

    for (const relFile of mdFiles) {
      checkedFiles += 1;
      const content = reader.readText(relFile) ?? "";
      const lines = content.split(/\r?\n/);
      const isSkillMd = relFile === skillMdRel;
      let inFence = false;
      let fenceChar = "";

      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx] ?? "";
        const lineNo = idx + 1;
        const trimmed = line.trim();

        // Rule 4: RETIRED_IDS checked on every line (with explicit reason-bearing exemption).
        const retiredExempt = hasAllowedRetiredComment(line);
        const lineExemptedRetiredIds = new Set();
        for (const [retiredId, adr] of Object.entries(RETIRED_IDS)) {
          const retiredRe = new RegExp(
            `(?<![A-Za-z0-9_.-])${escapeRegExp(retiredId)}(?![A-Za-z0-9_.-])`,
          );
          if (retiredRe.test(line)) {
            if (retiredExempt.valid) {
              lineExemptedRetiredIds.add(retiredId);
            } else {
              const suffix = retiredExempt.present
                ? " (allow-retired comment is missing a non-empty reason)"
                : "";
              violations.push({
                rule: "RETIRED_IDENTIFIER",
                file: relFile,
                line: lineNo,
                message: `Retired identifier '${retiredId}' (${adr}) is forbidden${suffix}.`,
              });
              lineExemptedRetiredIds.add(retiredId); // Avoid duplicate UNKNOWN_* error on same line.
            }
          }
        }

        // Skip YAML frontmatter body lines for body-only rules.
        if (isSkillMd && fmClosingIdx !== -1 && idx <= fmClosingIdx) {
          continue;
        }

        // Track Markdown code fences (``` or ~~~).
        const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
        if (fenceMatch && fenceMatch[1]) {
          const marker = fenceMatch[1][0];
          if (!inFence) {
            inFence = true;
            fenceChar = marker;
          } else if (marker === fenceChar) {
            inFence = false;
            fenceChar = "";
          }
          continue;
        }

        // Check Markdown links outside fenced code blocks.
        const handledCrossRef = new Set();
        if (!inFence) {
          MARKDOWN_LINK_REGEX.lastIndex = 0;
          let linkMatch;
          while ((linkMatch = MARKDOWN_LINK_REGEX.exec(line)) !== null) {
            const rawTarget = (linkMatch[1] ?? "").trim();
            if (
              rawTarget.length === 0 ||
              rawTarget.startsWith("#") ||
              EXTERNAL_URL_SCHEME_REGEX.test(rawTarget)
            ) {
              continue;
            }
            const cleanTarget = stripLinkSuffix(rawTarget);
            if (cleanTarget.length === 0) continue;
            const segments = cleanTarget.split("/");
            const resolved = path.posix.normalize(
              path.posix.join(path.posix.dirname(relFile), cleanTarget),
            );
            const escapesSkill =
              segments.includes("..") ||
              cleanTarget.startsWith("/") ||
              (!resolved.startsWith(`${skillDirRel}/`) && resolved !== skillDirRel);
            if (escapesSkill) {
              handledCrossRef.add(cleanTarget);
              violations.push({
                rule: "FORBIDDEN_CROSS_SKILL_REF",
                file: relFile,
                line: lineNo,
                message: `Link target '${rawTarget}' escapes self-contained skill directory '${skillDirRel}/' (ADR-0014).`,
              });
            } else if (!reader.exists(resolved)) {
              violations.push({
                rule: "BROKEN_RELATIVE_LINK",
                file: relFile,
                line: lineNo,
                message: `Relative link '${rawTarget}' resolves to missing file '${resolved}'.`,
              });
            }
          }

          // Catch plain-text `../` path references outside links too.
          if (line.includes("../") && handledCrossRef.size === 0) {
            violations.push({
              rule: "FORBIDDEN_CROSS_SKILL_REF",
              file: relFile,
              line: lineNo,
              message: `Cross-directory '../' reference is forbidden inside '${skillDirRel}/' (ADR-0014).`,
            });
          }
        }

        // Rule 5: Extract inline backtick snippets on non-fence-boundary lines.
        const backtickRegex = /`([^`\n]+)`/g;
        let btMatch;
        while ((btMatch = backtickRegex.exec(line)) !== null) {
          const snippet = btMatch[1] ?? "";

          PLUGIN_ID_IN_BACKTICK_REGEX.lastIndex = 0;
          let pluginMatch;
          while ((pluginMatch = PLUGIN_ID_IN_BACKTICK_REGEX.exec(snippet)) !== null) {
            const pluginId = pluginMatch[1];
            if (!pluginId || lineExemptedRetiredIds.has(pluginId)) continue;
            if (excludedClassicIds.has(pluginId)) {
              violations.push({
                rule: "UNKNOWN_PLUGIN_ID",
                file: relFile,
                line: lineNo,
                message: `Classic indicator '${pluginId}' is excluded by EXCLUDED_CLASSIC_SPEC_TYPES (ADR-0011) and is not a core plugin.`,
              });
            } else if (!validPluginIds.has(pluginId)) {
              violations.push({
                rule: "UNKNOWN_PLUGIN_ID",
                file: relFile,
                line: lineNo,
                message: `Unknown prefixed pluginId '${pluginId}' (not found in plugins/ or active classic indicators).`,
              });
            }
          }

          MCP_TOOL_CALL_IN_BACKTICK_REGEX.lastIndex = 0;
          let toolMatch;
          while ((toolMatch = MCP_TOOL_CALL_IN_BACKTICK_REGEX.exec(snippet)) !== null) {
            const toolName = toolMatch[1];
            if (!toolName || lineExemptedRetiredIds.has(toolName)) continue;
            if (!validMcpTools.has(toolName)) {
              violations.push({
                rule: "UNKNOWN_MCP_TOOL",
                file: relFile,
                line: lineNo,
                message: `Unknown MCP tool call '${toolName}(...)' (not found in MCP_TOOL_NAMES).`,
              });
            }
          }
        }
      }
    }
  }

  return {
    checkedSkills,
    checkedFiles,
    validPluginCount: validPluginIds.size,
    validMcpToolCount: validMcpTools.size,
    excludedClassicCount: excludedClassicIds.size,
    violations,
  };
}

function isContractPath(relPath) {
  return CONTRACT_REMINDER_PATHS.some((entry) =>
    entry.endsWith("/") ? relPath.startsWith(entry) : relPath === entry,
  );
}

export function checkSkillsReminder(options = {}) {
  const workspaceRoot = options.workspaceRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const rootAbs = path.resolve(workspaceRoot);
  let changedFiles = [];

  if (options.range) {
    const out = execFileSync("git", ["diff", "--name-only", "-z", options.range], {
      cwd: rootAbs,
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
    });
    changedFiles = out
      .toString("utf8")
      .split("\0")
      .filter((f) => f.length > 0);
  } else if (options.commit) {
    const out = execFileSync(
      "git",
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", options.commit],
      {
        cwd: rootAbs,
        encoding: "buffer",
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    changedFiles = out
      .toString("utf8")
      .split("\0")
      .filter((f) => f.length > 0);
  }

  const touchedContractPaths = changedFiles.filter(isContractPath);
  const touchedSkills = changedFiles.some((f) => f.startsWith("skills/"));
  const shouldRemind = touchedContractPaths.length > 0 && !touchedSkills;

  return {
    shouldRemind,
    touchedContractPaths,
    touchedSkills,
    message: shouldRemind
      ? `check-skills reminder (non-blocking): diff touched ${touchedContractPaths.slice(0, 8).join(", ")}${touchedContractPaths.length > 8 ? ` (+${touchedContractPaths.length - 8} more)` : ""} without updating skills/. Please confirm skill contracts remain accurate.`
      : "",
  };
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root" && argv[i + 1]) {
      parsed.workspaceRoot = argv[i + 1];
      i += 1;
    } else if (arg === "--git-ref" && argv[i + 1]) {
      parsed.gitRef = argv[i + 1];
      i += 1;
    } else if (arg === "--remind-range" && argv[i + 1]) {
      parsed.remindRange = argv[i + 1];
      i += 1;
    } else if (arg === "--remind-commit" && argv[i + 1]) {
      parsed.remindCommit = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return parsed;
}

const isCliEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.remindRange || args.remindCommit) {
      const reminder = checkSkillsReminder({
        ...(args.workspaceRoot ? { workspaceRoot: args.workspaceRoot } : {}),
        ...(args.remindRange ? { range: args.remindRange } : {}),
        ...(args.remindCommit ? { commit: args.remindCommit } : {}),
      });
      if (reminder.shouldRemind) {
        process.stderr.write(`${reminder.message}\n`);
      }
      process.exitCode = 0;
    } else {
      const report = checkSkills({
        ...(args.workspaceRoot ? { workspaceRoot: args.workspaceRoot } : {}),
        ...(args.gitRef ? { gitRef: args.gitRef } : {}),
      });
      if (report.violations.length > 0) {
        for (const v of report.violations) {
          process.stderr.write(`[${v.rule}] ${v.file}:${v.line} — ${v.message}\n`);
        }
        process.stderr.write(
          `Skills check failed with ${report.violations.length} violation(s) across ${report.checkedSkills} skill(s) / ${report.checkedFiles} markdown file(s).\n`,
        );
        process.exitCode = 1;
      } else {
        process.stdout.write(
          `Skills check passed: ${report.checkedSkills} skill(s), ${report.checkedFiles} markdown file(s), ${report.validPluginCount} plugin ID(s), ${report.validMcpToolCount} MCP tool(s), 0 violations.\n`,
        );
      }
    }
  } catch (error) {
    process.stderr.write(
      `check-skills error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
