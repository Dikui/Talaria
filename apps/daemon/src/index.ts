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
  createDemoHealthFaultController,
  type DemoFaultInjectionOptions,
  type DemoFixturesBundle,
  type DemoHealthFaultController,
  type DemoHealthFaultScenario,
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
