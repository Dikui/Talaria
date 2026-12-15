#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PLIST_BUDDY = "/usr/libexec/PlistBuddy";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
export const TALARIA_LAUNCHER_BUNDLE_ID = "com.talaria.desktop";
export const TALARIA_LAUNCHER_ICON_FILE = "talaria.icns";

function getProtectedTargetRoots() {
  const home = path.resolve(os.homedir());
  return new Set([
    path.parse(home).root,
    home,
    path.resolve("/Applications"),
    path.resolve("/System"),
    path.resolve("/Users"),
    path.resolve("/Library"),
    path.resolve("/usr"),
    path.resolve("/bin"),
    path.resolve("/sbin"),
    path.resolve("/etc"),
    path.resolve("/var"),
    path.resolve("/tmp"),
    path.resolve("/private"),
    path.resolve("/opt"),
    path.join(home, "Applications"),
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "Downloads"),
  ]);
}

export function readBundleIdentifier(plistPath) {
  if (existsSync(PLIST_BUDDY)) {
    try {
      const value = execFileSync(PLIST_BUDDY, ["-c", "Print :CFBundleIdentifier", plistPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (value) return value;
    } catch {
      // Fall back to XML inspection if PlistBuddy fails or key is absent
    }
  }
  try {
    const xml = readFileSync(plistPath, "utf8");
    const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(xml);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

export function validateLauncherTarget(targetPath, options = {}) {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    throw new Error("Launcher target path must be a non-empty string");
  }

  const resolved = path.resolve(targetPath);
  if (getProtectedTargetRoots().has(resolved)) {
    throw new Error(`Refusing to overwrite protected directory: ${resolved}`);
  }

  const baseName = path.basename(resolved);
  if (!baseName.endsWith(".app") || baseName.length <= ".app".length) {
    throw new Error(`Launcher target must be a named .app bundle path: ${resolved}`);
  }

  let stat = null;
  try {
    stat = lstatSync(resolved);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      stat = null;
    } else {
      throw error;
    }
  }

  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to overwrite non-bundle target: ${resolved}`);
    }
    const infoPlistPath = path.join(resolved, "Contents", "Info.plist");
    let plistStat = null;
    try {
      plistStat = lstatSync(infoPlistPath);
    } catch {
      plistStat = null;
    }
    if (!plistStat || !plistStat.isFile()) {
      throw new Error(
        `Refusing to overwrite existing .app directory without Contents/Info.plist: ${resolved}`,
      );
    }
    const readId = options.readBundleId ?? readBundleIdentifier;
    const bundleId = readId(infoPlistPath);
    if (bundleId !== TALARIA_LAUNCHER_BUNDLE_ID) {
      throw new Error(
        `Refusing to overwrite bundle with mismatched CFBundleIdentifier "${bundleId ?? ""}" (expected "${TALARIA_LAUNCHER_BUNDLE_ID}"): ${resolved}`,
      );
    }
  }

  return resolved;
}

export function swapAppBundleWithBackup(tmpAppPath, targetPath, options = {}) {
  const target = validateLauncherTarget(targetPath, options);
  const hasExisting = existsSync(target);
  const backupPath = existsSync(`${target}.bak`)
    ? `${target}.bak-${process.pid}`
    : `${target}.bak`;

  if (hasExisting) {
    renameSync(target, backupPath);
  }

  try {
    renameSync(tmpAppPath, target);
  } catch (error) {
    if (hasExisting && !existsSync(target) && existsSync(backupPath)) {
      try {
        renameSync(backupPath, target);
      } catch {
        // Best-effort rollback; backup stays intact at backupPath
      }
    }
    throw error;
  }

  if (hasExisting && existsSync(backupPath)) {
    rmSync(backupPath, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  let target = path.join(os.homedir(), "Applications", "Talaria.app");
  let mode = "live";
  let keepDaemon = false;
  let launch = true;
  let sign;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--target requires a path argument");
      }
      target = path.resolve(next);
      i += 1;
    } else if (arg === "--mode") {
      const next = argv[i + 1];
      if (next !== "live" && next !== "demo") {
        throw new Error(`Invalid --mode value "${next ?? ""}" (expected "live" or "demo")`);
      }
      mode = next;
      i += 1;
    } else if (arg === "--sign") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--sign requires an identity argument");
      }
      sign = next;
      i += 1;
    } else if (arg === "--keep-daemon") {
      keepDaemon = true;
    } else if (arg === "--no-launch") {
      launch = false;
    } else if (arg === "--launch") {
      launch = true;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node scripts/install-macos-launcher.mjs [--target <path>] [--mode live|demo] [--sign auto|-|<identity>] [--keep-daemon] [--launch|--no-launch]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { target, mode, keepDaemon, launch, sign };
}

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: "pipe" });
}

const PREFERRED_CODESIGN_PREFIXES = [
  { prefix: "Developer ID Application:", kind: "Developer ID Application" },
  { prefix: "Apple Development:", kind: "Apple Development" },
  { prefix: "Mac Developer:", kind: "Mac Developer" },
];

export function parseCodesignIdentities(output) {
  if (typeof output !== "string" || output.length === 0) {
    return [];
  }
  const identities = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"\s*$/.exec(line);
    if (match) {
      identities.push({ hash: match[1], name: match[2] });
    }
  }
  return identities;
}

export function selectPreferredCodesignIdentity(identities) {
  if (!Array.isArray(identities)) {
    return null;
  }
  for (const { prefix, kind } of PREFERRED_CODESIGN_PREFIXES) {
    const match = identities.find((item) => item && typeof item.name === "string" && item.name.startsWith(prefix));
    if (match) {
      return { hash: match.hash, name: match.name, kind };
    }
  }
  return null;
}

export function listLocalCodesignIdentities() {
  try {
    const stdout = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseCodesignIdentities(stdout);
  } catch {
    return [];
  }
}

export function resolveCodesignIdentity({
  requested,
  env = process.env,
  listIdentities = listLocalCodesignIdentities,
} = {}) {
  const raw = (requested ?? env?.TALARIA_CODESIGN_IDENTITY ?? "auto").trim();
  if (!raw || raw.toLowerCase() === "auto") {
    let identities = [];
    try {
      identities = listIdentities();
    } catch {
      identities = [];
    }
    const selected = selectPreferredCodesignIdentity(identities);
    if (selected) {
      return {
        identity: selected.hash,
        label: `${selected.kind} (auto)`,
        mode: "auto",
        isAdhoc: false,
      };
    }
    return {
      identity: "-",
      label: "ad-hoc (auto fallback)",
      mode: "auto",
      isAdhoc: true,
    };
  }

  if (raw === "-" || raw.toLowerCase() === "adhoc") {
    return {
      identity: "-",
      label: "ad-hoc (explicit)",
      mode: "explicit",
      isAdhoc: true,
    };
  }

  return {
    identity: raw,
    label: "custom (explicit)",
    mode: "explicit",
    isAdhoc: false,
  };
}

export function signAppBundle(
  appPath,
  resolvedSigning,
  { runCmd = run, stderr = process.stderr } = {},
) {
  try {
    runCmd("codesign", ["--force", "--deep", "--sign", resolvedSigning.identity, appPath]);
    return resolvedSigning;
  } catch (error) {
    if (resolvedSigning.mode === "auto" && !resolvedSigning.isAdhoc) {
      stderr.write(
        "Warning: automatic code signing failed; falling back to ad-hoc signature (-).\n",
      );
      runCmd("codesign", ["--force", "--deep", "--sign", "-", appPath]);
      return {
        identity: "-",
        label: "ad-hoc (fallback after codesign error)",
        mode: "auto",
        isAdhoc: true,
      };
    }
    throw error;
  }
}

function plistKeyExists(plistPath, key) {
  try {
    run(PLIST_BUDDY, ["-c", `Print :${key}`, plistPath]);
    return true;
  } catch {
    return false;
  }
}

function plistSetOrAddString(plistPath, key, value) {
  const action = plistKeyExists(plistPath, key)
    ? `Set :${key} ${value}`
    : `Add :${key} string ${value}`;
  run(PLIST_BUDDY, ["-c", action, plistPath]);
}

function plistSetIfPresent(plistPath, key, value) {
  if (plistKeyExists(plistPath, key)) {
    run(PLIST_BUDDY, ["-c", `Set :${key} ${value}`, plistPath]);
  }
}

function plistDeleteIfPresent(plistPath, key) {
  if (plistKeyExists(plistPath, key)) {
    run(PLIST_BUDDY, ["-c", `Delete :${key}`, plistPath]);
  }
}

export function installAppIcon(appBundlePath, iconSourcePath, options = {}) {
  if (typeof iconSourcePath !== "string" || !existsSync(iconSourcePath)) {
    throw new Error(`App icon file not found: ${String(iconSourcePath)}`);
  }

  const resourcesDir = path.join(appBundlePath, "Contents", "Resources");
  mkdirSync(resourcesDir, { recursive: true });
  copyFileSync(iconSourcePath, path.join(resourcesDir, TALARIA_LAUNCHER_ICON_FILE));
  rmSync(path.join(resourcesDir, "electron.icns"), { force: true });

  const infoPlistPath = path.join(appBundlePath, "Contents", "Info.plist");
  const setPlistIcon =
    options.setPlistIcon ??
    ((plistPath, iconFile) => {
      plistSetOrAddString(plistPath, "CFBundleIconFile", iconFile);
    });
  setPlistIcon(infoPlistPath, TALARIA_LAUNCHER_ICON_FILE);
}

function cloneAppBundle(srcApp, dstApp) {
  try {
    run("cp", ["-Rc", srcApp, dstApp]);
  } catch {
    rmSync(dstApp, { recursive: true, force: true });
    run("cp", ["-R", srcApp, dstApp]);
  }
}

function listMatchingGuiPids(execPaths) {
  let stdout = "";
  try {
    stdout = execFileSync("ps", ["-ax", "-o", "pid=,args="], { encoding: "utf8" });
  } catch {
    return [];
  }

  const pids = [];
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[2];
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    if (cmd.includes("apps/daemon/dist/cli.js")) continue;
    if (execPaths.some((execPath) => cmd === execPath || cmd.startsWith(`${execPath} `))) {
      pids.push(pid);
    }
  }
  return pids;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidsExit(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isPidAlive(pid))) {
      return;
    }
    await delay(100);
  }
}

async function stopExistingInstances(target, electronAppPath) {
  const targetExec = path.join(target, "Contents", "MacOS", "Talaria");
  const electronExec = path.join(electronAppPath, "Contents", "MacOS", "Electron");
  const initialPids = listMatchingGuiPids([targetExec, electronExec]);
  if (initialPids.length === 0) {
    return 0;
  }

  const targetPids = listMatchingGuiPids([targetExec]);
  if (targetPids.length > 0) {
    try {
      run("osascript", ["-e", 'tell application id "com.talaria.desktop" to quit']);
    } catch {
      // Ignore AppleScript quit error if app is already closing or unresponsive
    }
    await waitForPidsExit(targetPids, 2500);
  }

  const remainingPids = listMatchingGuiPids([targetExec, electronExec]);
  for (const pid of remainingPids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore if already exited
    }
  }
  if (remainingPids.length > 0) {
    await waitForPidsExit(remainingPids, 2500);
  }

  return initialPids.filter((pid) => !isPidAlive(pid)).length;
}

export function buildLauncherSource({ repoRoot, desktopDir, mainEntry, rendererHtml, defaultArgs }) {
  return `"use strict";
const { existsSync, mkdirSync, appendFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, dialog } = require("electron");

const REPO_ROOT = ${JSON.stringify(repoRoot)};
const DESKTOP_DIR = ${JSON.stringify(desktopDir)};
const MAIN_ENTRY = ${JSON.stringify(mainEntry)};
const RENDERER_HTML = ${JSON.stringify(rendererHtml)};
const DEFAULT_ARGS = ${JSON.stringify(defaultArgs)};

function logLauncherError(message) {
  try {
    const dataDir = process.env.TALARIA_DATA_DIR?.trim() || path.join(os.homedir(), ".talaria", "v2-data");
    const runtimeDir = path.join(dataDir, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    const logPath = path.join(runtimeDir, "desktop-launcher.log");
    appendFileSync(logPath, \`[\${new Date().toISOString()}] \${message}\\n\`, "utf8");
  } catch {
    // Ignore logging failures
  }
}

app.setName("Talaria");
app.setPath("userData", path.join(app.getPath("appData"), "Talaria"));
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  process.exit(0);
}

if (process.platform === "darwin") {
  const disabledFeatures = app.commandLine
    .getSwitchValue("disable-features")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (!disabledFeatures.includes("MacWebContentsOcclusion")) {
    disabledFeatures.push("MacWebContentsOcclusion");
  }
  app.commandLine.appendSwitch("disable-features", disabledFeatures.join(","));
}

void app.whenReady().then(async () => {
  if (!existsSync(MAIN_ENTRY) || !existsSync(RENDERER_HTML)) {
    const msg = \`未找到编译产物，请先在仓库目录运行 pnpm build：\\n\${REPO_ROOT}\`;
    logLauncherError(msg);
    dialog.showErrorBox("Talaria 尚未构建", msg);
    app.quit();
    return;
  }

  try {
    process.chdir(DESKTOP_DIR);
  } catch {
    // Ignore chdir failure
  }

  const extraArgs = process.argv.slice(1).filter((arg) => !arg.startsWith("-psn_"));
  const { startElectronWorkbench } = await import(pathToFileURL(MAIN_ENTRY).href);
  await startElectronWorkbench([...DEFAULT_ARGS, ...extraArgs]);
}).catch((error) => {
  const msg = error instanceof Error ? (error.stack || error.message) : String(error);
  logLauncherError(msg);
  dialog.showErrorBox("Talaria 启动失败", msg);
  app.quit();
});
`;
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error(`This launcher installer only supports macOS (current platform: ${process.platform})`);
  }

  const { target: rawTarget, mode, keepDaemon, launch, sign } = parseArgs(process.argv.slice(2));
  const resolvedSigning = resolveCodesignIdentity({ requested: sign });
  const target = validateLauncherTarget(rawTarget);
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const desktopDir = path.join(repoRoot, "apps", "desktop");
  const mainEntry = path.join(desktopDir, "dist", "electron", "main.js");
  const rendererHtml = path.join(desktopDir, "dist", "renderer", "index.html");
  const appIconPath = path.join(desktopDir, "assets", TALARIA_LAUNCHER_ICON_FILE);
  const versionPath = path.join(repoRoot, "VERSION");
  const version = existsSync(versionPath)
    ? readFileSync(versionPath, "utf8").trim() || "0.1.0"
    : "0.1.0";

  const desktopRequire = createRequire(path.join(desktopDir, "package.json"));
  const electronPkgPath = desktopRequire.resolve("electron/package.json");
  const electronAppPath = path.join(path.dirname(electronPkgPath), "dist", "Electron.app");
  if (!existsSync(electronAppPath)) {
    throw new Error(`Electron.app not found at ${electronAppPath}`);
  }

  const targetParent = path.dirname(target);
  mkdirSync(targetParent, { recursive: true });
  const tmpAppPath = path.join(targetParent, `.${path.basename(target)}.tmp-${process.pid}`);
  rmSync(tmpAppPath, { recursive: true, force: true });

  try {
    cloneAppBundle(electronAppPath, tmpAppPath);

    const macOsDir = path.join(tmpAppPath, "Contents", "MacOS");
    renameSync(path.join(macOsDir, "Electron"), path.join(macOsDir, "Talaria"));

    const mainPlist = path.join(tmpAppPath, "Contents", "Info.plist");
    plistSetOrAddString(mainPlist, "CFBundleName", "Talaria");
    plistSetOrAddString(mainPlist, "CFBundleDisplayName", "Talaria");
    plistSetOrAddString(mainPlist, "CFBundleExecutable", "Talaria");
    plistSetOrAddString(mainPlist, "CFBundleIdentifier", "com.talaria.desktop");
    plistSetOrAddString(mainPlist, "CFBundleShortVersionString", version);
    plistSetOrAddString(mainPlist, "CFBundleVersion", version);
    plistDeleteIfPresent(mainPlist, "ElectronAsarIntegrity");

    const frameworksDir = path.join(tmpAppPath, "Contents", "Frameworks");
    const helpers = [
      { suffix: "", idSuffix: "" },
      { suffix: " (GPU)", idSuffix: ".gpu" },
      { suffix: " (Plugin)", idSuffix: ".plugin" },
      { suffix: " (Renderer)", idSuffix: ".renderer" },
    ];

    for (const { suffix, idSuffix } of helpers) {
      const oldBundle = path.join(frameworksDir, `Electron Helper${suffix}.app`);
      const newBundle = path.join(frameworksDir, `Talaria Helper${suffix}.app`);
      if (!existsSync(oldBundle)) {
        throw new Error(`Expected Electron helper bundle not found: ${oldBundle}`);
      }
      renameSync(oldBundle, newBundle);

      const helperBinDir = path.join(newBundle, "Contents", "MacOS");
      const newExecName = `Talaria Helper${suffix}`;
      renameSync(
        path.join(helperBinDir, `Electron Helper${suffix}`),
        path.join(helperBinDir, newExecName),
      );

      const helperPlist = path.join(newBundle, "Contents", "Info.plist");
      plistSetOrAddString(helperPlist, "CFBundleName", newExecName);
      plistSetIfPresent(helperPlist, "CFBundleDisplayName", newExecName);
      plistSetOrAddString(helperPlist, "CFBundleExecutable", newExecName);
      plistSetOrAddString(helperPlist, "CFBundleIdentifier", `com.talaria.desktop.helper${idSuffix}`);
    }

    const resourcesDir = path.join(tmpAppPath, "Contents", "Resources");
    rmSync(path.join(resourcesDir, "default_app.asar"), { force: true });

    const appDir = path.join(resourcesDir, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      path.join(appDir, "package.json"),
      `${JSON.stringify(
        {
          name: "talaria-local-launcher",
          version,
          private: true,
          main: "launcher.cjs",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const defaultArgs = [mode === "demo" ? "--demo" : "--live"];
    if (keepDaemon) {
      defaultArgs.push("--keep-daemon");
    }

    writeFileSync(
      path.join(appDir, "launcher.cjs"),
      buildLauncherSource({ repoRoot, desktopDir, mainEntry, rendererHtml, defaultArgs }),
      "utf8",
    );

    installAppIcon(tmpAppPath, appIconPath);

    const appliedSigning = signAppBundle(tmpAppPath, resolvedSigning);

    const stoppedCount = await stopExistingInstances(target, electronAppPath);

    swapAppBundleWithBackup(tmpAppPath, target);

    if (existsSync(LSREGISTER)) {
      try {
        run(LSREGISTER, ["-u", electronAppPath]);
      } catch {
        // Non-fatal LaunchServices unregister warning
      }
      try {
        run(LSREGISTER, ["-f", target]);
      } catch {
        // Non-fatal LaunchServices registration warning
      }
    }

    try {
      const now = new Date();
      utimesSync(target, now, now);
    } catch {
      // Non-fatal mtime touch warning
    }

    if (launch) {
      run("open", [target]);
    }

    process.stdout.write(
      [
        `Installed Talaria launcher app: ${target}`,
        `Mode: ${mode}${keepDaemon ? " (--keep-daemon)" : ""}`,
        `Code signature: ${appliedSigning.label}`,
        `Repository: ${repoRoot}`,
        ...(stoppedCount > 0 ? [`Stopped existing instances: ${stoppedCount}`] : []),
        `Launched: ${launch ? target : "skipped (--no-launch)"}`,
      ].join("\n") + "\n",
    );
  } catch (error) {
    rmSync(tmpAppPath, { recursive: true, force: true });
    throw error;
  }
}

const isCliEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
