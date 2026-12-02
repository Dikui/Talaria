#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TimeframeSchema,
  assertDecimalStr,
  type Timeframe,
} from "@talaria/types";
import { createResearchScanner } from "./scanner.js";
import type { HistoricalScanReport, LookAheadAuditReport } from "./types.js";

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk),
};

const USAGE_TEXT = [
  "Usage:",
  "  talaria-research scan --data-dir <dir> --plugins-dir <dir> --instrument <id> --timeframe <tf> --from <ts|iso> --to <ts|iso> [--horizon-bars <n>] [--warmup-bars <n>] [--touch-tolerance-pct <dec>] [--plugins <id1,id2>] [--format <json|summary>]",
  "  talaria-research audit --data-dir <dir> --plugins-dir <dir> --instrument <id> --timeframe <tf> [--cutoffs <ts1,ts2,...>] [--sample-count <n>] [--warmup-bars <n>] [--plugins <id1,id2>] [--format <json|summary>]",
  "",
].join("\n");

function parseFlags(args: readonly string[]): {
  readonly flags: Map<string, string[]>;
  readonly help: boolean;
} {
  const flags = new Map<string, string[]>();
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const eqIdx = token.indexOf("=");
    let key: string;
    let value: string;
    if (eqIdx !== -1) {
      key = token.slice(2, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for flag --${key}`);
      }
      value = next;
      i += 1;
    }
    const existing = flags.get(key) ?? [];
    existing.push(value);
    flags.set(key, existing);
  }

  return { flags, help };
}

function getSingleFlag(flags: ReadonlyMap<string, string[]>, name: string): string | undefined {
  const values = flags.get(name);
  if (!values || values.length === 0) {
    return undefined;
  }
  return values[values.length - 1];
}

function requireSingleFlag(flags: ReadonlyMap<string, string[]>, name: string): string {
  const value = getSingleFlag(flags, name);
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Missing required flag --${name}`);
  }
  return value;
}

function parseTimestamp(raw: string, flagName: string): number {
  if (/^\d+$/.test(raw.trim())) {
    const ms = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(ms) || ms < 0) {
      throw new RangeError(`Invalid timestamp for --${flagName}: ${raw}`);
    }
    return ms;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RangeError(`Invalid timestamp or ISO date for --${flagName}: ${raw}`);
  }
  return Math.trunc(parsed);
}

function parseOptionalPositiveInt(
  flags: ReadonlyMap<string, string[]>,
  name: string,
): number | undefined {
  const raw = getSingleFlag(flags, name);
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new RangeError(`Flag --${name} must be a non-negative integer, got: ${raw}`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parsePluginIds(flags: ReadonlyMap<string, string[]>): string[] | undefined {
  const rawList = [...(flags.get("plugins") ?? []), ...(flags.get("plugin") ?? [])];
  if (rawList.length === 0) {
    return undefined;
  }
  const ids = rawList
    .flatMap((entry) => entry.split(","))
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return ids.length > 0 ? ids : undefined;
}

function formatScanSummary(report: HistoricalScanReport): string {
  const lines = [
    `Scan ${report.instrumentId} (${report.timeframe}) [${report.startTs}..${report.endTs}]`,
    `Bars scanned: ${report.barsScanned}, Horizon: ${report.horizonBars}, Total events: ${report.summary.totalEvents}`,
    `Touches: ${report.summary.touches} (rate=${report.summary.touchRate}), Bounces: ${report.summary.bounces} (rate=${report.summary.bounceRate}), Breaks: ${report.summary.breaks} (rate=${report.summary.breakRate})`,
    `MFE%: mean=${report.summary.meanMfePct}, median=${report.summary.medianMfePct} | MAE%: mean=${report.summary.meanMaePct}, median=${report.summary.medianMaePct}`,
    `Coverage warnings: ${report.warnings.length}`,
  ];
  for (const warning of report.warnings) {
    lines.push(
      `  ! [${warning.code}] (${warning.dataKind}, plugins=${warning.pluginIds.join(",")}): ${warning.message}`,
    );
  }
  for (const [pluginId, breakdown] of Object.entries(report.byPlugin)) {
    lines.push(
      `  - ${pluginId} (${breakdown.pluginKind}): events=${breakdown.summary.totalEvents}, touches=${breakdown.summary.touches}, bounces=${breakdown.summary.bounces}, breaks=${breakdown.summary.breaks}, meanMfePct=${breakdown.summary.meanMfePct}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatAuditSummary(report: LookAheadAuditReport): string {
  const lines = [
    `Audit ${report.instrumentId} (${report.timeframe}): ${report.passed ? "PASSED" : "FAILED"}`,
    `Checked cutoffs (${report.checkedCutoffs.length}): ${report.checkedCutoffs.join(", ")}`,
    `Checked plugins: ${report.checkedPlugins.join(", ")}`,
    `Mismatches: ${report.mismatches.length}`,
  ];
  for (const mismatch of report.mismatches) {
    lines.push(
      `  - cutoff=${mismatch.cutoffTs} plugin=${mismatch.pluginId} reason=${mismatch.reason}${mismatch.detail ? ` (${mismatch.detail})` : ""}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

interface CommonCliOptions {
  readonly dataDir: string;
  readonly pluginsDir: string;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly warmupBars: number | undefined;
  readonly pluginIds: string[] | undefined;
  readonly format: "json" | "summary";
}

function parseCommonCliOptions(flags: ReadonlyMap<string, string[]>): CommonCliOptions {
  const dataDir = getSingleFlag(flags, "data-dir") ?? process.env.TALARIA_DATA_DIR;
  if (!dataDir) {
    throw new Error("Missing required flag --data-dir (or TALARIA_DATA_DIR env var)");
  }
  const pluginsDir = getSingleFlag(flags, "plugins-dir") ?? path.resolve(process.cwd(), "plugins");
  const instrumentId = requireSingleFlag(flags, "instrument");
  const timeframe: Timeframe = TimeframeSchema.parse(requireSingleFlag(flags, "timeframe"));
  const warmupBars = parseOptionalPositiveInt(flags, "warmup-bars");
  const pluginIds = parsePluginIds(flags);
  const format = getSingleFlag(flags, "format") ?? "json";
  if (format !== "json" && format !== "summary") {
    throw new Error(`Invalid --format value '${format}'; expected 'json' or 'summary'`);
  }
  return {
    dataDir,
    pluginsDir,
    instrumentId,
    timeframe,
    warmupBars,
    pluginIds,
    format,
  };
}

async function handleScan(args: readonly string[], io: CliIo): Promise<number> {
  const { flags, help } = parseFlags(args);
  if (help) {
    io.stdout(USAGE_TEXT);
    return 0;
  }

  const common = parseCommonCliOptions(flags);
  const startTs = parseTimestamp(requireSingleFlag(flags, "from"), "from");
  const endTs = parseTimestamp(requireSingleFlag(flags, "to"), "to");
  const horizonBars = parseOptionalPositiveInt(flags, "horizon-bars");
  const tolRaw = getSingleFlag(flags, "touch-tolerance-pct");
  const touchTolerancePct = tolRaw !== undefined ? assertDecimalStr(tolRaw) : undefined;

  const scanner = createResearchScanner({
    dataDir: common.dataDir,
    pluginsDir: common.pluginsDir,
  });
  try {
    const report = await scanner.scan({
      instrumentId: common.instrumentId,
      timeframe: common.timeframe,
      startTs,
      endTs,
      ...(common.pluginIds !== undefined ? { pluginIds: common.pluginIds } : {}),
      ...(horizonBars !== undefined ? { horizonBars } : {}),
      ...(common.warmupBars !== undefined ? { warmupBars: common.warmupBars } : {}),
      ...(touchTolerancePct !== undefined ? { touchTolerancePct } : {}),
    });
    io.stdout(
      common.format === "summary"
        ? formatScanSummary(report)
        : `${JSON.stringify(report, null, 2)}\n`,
    );
    return 0;
  } finally {
    await scanner.close();
  }
}

async function handleAudit(args: readonly string[], io: CliIo): Promise<number> {
  const { flags, help } = parseFlags(args);
  if (help) {
    io.stdout(USAGE_TEXT);
    return 0;
  }

  const common = parseCommonCliOptions(flags);
  const sampleCount = parseOptionalPositiveInt(flags, "sample-count");
  const rawCutoffs = flags.get("cutoffs") ?? [];
  const cutoffTimestamps =
    rawCutoffs.length > 0
      ? rawCutoffs
          .flatMap((entry) => entry.split(","))
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
          .map((item) => parseTimestamp(item, "cutoffs"))
      : undefined;

  const scanner = createResearchScanner({
    dataDir: common.dataDir,
    pluginsDir: common.pluginsDir,
  });
  try {
    const report = await scanner.runLookAheadAudit({
      instrumentId: common.instrumentId,
      timeframe: common.timeframe,
      ...(cutoffTimestamps !== undefined ? { cutoffTimestamps } : {}),
      ...(sampleCount !== undefined ? { sampleCount } : {}),
      ...(common.warmupBars !== undefined ? { warmupBars: common.warmupBars } : {}),
      ...(common.pluginIds !== undefined ? { pluginIds: common.pluginIds } : {}),
    });
    io.stdout(
      common.format === "summary"
        ? formatAuditSummary(report)
        : `${JSON.stringify(report, null, 2)}\n`,
    );
    return report.passed ? 0 : 1;
  } finally {
    await scanner.close();
  }
}

export async function runResearchCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    io.stdout(USAGE_TEXT);
    return 0;
  }

  const [subcommand, ...rest] = argv;
  try {
    switch (subcommand) {
      case "scan":
        return await handleScan(rest, io);
      case "audit":
        return await handleAudit(rest, io);
      default:
        io.stderr(`Unknown subcommand '${subcommand}'.\n${USAGE_TEXT}`);
        return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${message}\n`);
    return 1;
  }
}

const isCliEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  runResearchCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
