export const DAEMON_PACKAGE = "@talaria/daemon" as const;

export { parseDaemonCliArgs, runDaemonCli, type DaemonCliArgs } from "./cli.js";
export {
  resolveDefaultDataDir,
  startTalariaDaemon,
  type DaemonRunMode,
  type StreamTarget,
  type TalariaDaemon,
  type TalariaDaemonOptions,
} from "./daemon.js";
export {
  DEMO_BASE_TS,
  buildDefaultDemoFixtures,
  buildDemoTick,
  type DemoFixturesBundle,
} from "./demo-fixtures.js";
export {
  buildDaemonProxyEnv,
  mergeNoProxyList,
  normalizeHttpProxyUrl,
  normalizeProxyUrl,
  parseElectronProxyString,
  parseScutilProxyOutput,
  resolveUpstreamProxyUrl,
  shouldBypassProxy,
} from "@talaria/data-foundation";
