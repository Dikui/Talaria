#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PLIST_BUDDY = "/usr/libexec/PlistBuddy";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

function parseArgs(argv) {
  let target = path.join(os.homedir(), "Applications", "Talaria.app");
  let mode = "live";
  let keepDaemon = false;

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
    } else if (arg === "--keep-daemon") {
      keepDaemon = true;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node scripts/install-macos-launcher.mjs [--target <path>] [--mode live|demo] [--keep-daemon]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { target, mode, keepDaemon };
}

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: "pipe" });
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

function buildLauncherSource({ repoRoot, desktopDir, mainEntry, rendererHtml, defaultArgs }) {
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

  const { target, mode, keepDaemon } = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const desktopDir = path.join(repoRoot, "apps", "desktop");
  const mainEntry = path.join(desktopDir, "dist", "electron", "main.js");
  const rendererHtml = path.join(desktopDir, "dist", "renderer", "index.html");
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

    run("codesign", ["--force", "--deep", "--sign", "-", tmpAppPath]);

    const stoppedCount = await stopExistingInstances(target, electronAppPath);

    rmSync(target, { recursive: true, force: true });
    renameSync(tmpAppPath, target);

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

    process.stdout.write(
      [
        `Installed Talaria launcher app: ${target}`,
        `Mode: ${mode}${keepDaemon ? " (--keep-daemon)" : ""}`,
        `Repository: ${repoRoot}`,
        ...(stoppedCount > 0 ? [`Stopped existing instances: ${stoppedCount}`] : []),
      ].join("\n") + "\n",
    );
  } catch (error) {
    rmSync(tmpAppPath, { recursive: true, force: true });
    throw error;
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});
