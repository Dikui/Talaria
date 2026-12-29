import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DataFoundationPort, InstrumentCatalog, Timeframe } from "@talaria/types";
import {
  FixtureMarketFeed,
  MultiVenueMarketFeed,
  RemoteHubMarketFeed,
  TalariaDataFoundation,
  type FixtureFeedPayload,
  type MarketFeed,
} from "@talaria/data-foundation";
import { DeterministicCore, PluginRegistry } from "@talaria/core";
import { SystemHealthMonitor, type SystemHealthMonitorOptions } from "@talaria/health";
import {
  AgentReplayManager,
  BacktestEngine,
  ResearchJobManager,
  createResearchScanner,
} from "@talaria/research";
import {
  GatewayServer,
  PermissionGateway,
  type HistoricalScanInput,
  type ServiceDescriptor,
} from "@talaria/gateway";
import {
  buildDefaultDemoFixtures,
  buildDemoTick,
  createDemoHealthFaultController,
  type DemoHealthFaultController,
  type DemoHealthFaultScenario,
} from "./demo-fixtures.js";
import { readMarketDataHubConfig } from "./market-data-hub.js";
import { readMarketDataProxy } from "./market-data-proxy.js";

export interface StreamTarget {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
}

export interface TalariaDaemonOptions {
  readonly dataDir?: string;
  readonly pluginsDir?: string;
  readonly userPluginsDir?: string;
  readonly port?: number;
  readonly demoFixtures?: boolean;
  readonly live?: boolean;
  /** When false (default), execution engine rejects live sub-accounts and downgrades live-capable ACTIVE mode. */
  readonly allowLiveTrading?: boolean;
  readonly fixturePayload?: FixtureFeedPayload;
  readonly fixtureFilePath?: string;
  readonly marketFeed?: MarketFeed;
  readonly researchScanner?: HistoricalScanInput;
  readonly streamInstruments?: readonly StreamTarget[];
  readonly maxPendingDraftsPerInstrument?: number;
  readonly demoTickIntervalMs?: number;
  readonly healthMonitor?: SystemHealthMonitor;
  readonly healthOptions?: Omit<SystemHealthMonitorOptions, "dbPath" | "now"> & {
    readonly dbPath?: string | null;
  };
  readonly demoFaultScenario?: DemoHealthFaultScenario;
  readonly now?: () => number;
}

export interface TalariaDaemon {
  readonly dataDir: string;
  readonly healthMonitor: SystemHealthMonitor;
  readonly demoFaults: DemoHealthFaultController;
  readonly dataFoundation: TalariaDataFoundation;
  readonly registry: PluginRegistry;
  readonly core: DeterministicCore;
  readonly gateway: PermissionGateway;
  readonly server: GatewayServer;
  readonly descriptor: ServiceDescriptor;
  readonly demoCutoffTs: number;
  setResearchScanner(scanner: HistoricalScanInput | undefined): void;
  stop(): Promise<void>;
}

const DEFAULT_STREAM_TARGETS: readonly StreamTarget[] = [
  { instrumentId: "BINANCE:BTC-USDT-PERP", timeframe: "1m" },
];

export type DaemonRunMode = "live" | "demo";

const DAEMON_MODE_MARKER_FILE = "daemon-mode.json";

const READONLY_SCAN_FEED: MarketFeed = {
  async fetchHistoricalBars() {
    throw new Error("Read-only online ResearchScanner cannot fetch historical bars");
  },
  async fetchHistoricalDerivatives() {
    throw new Error("Read-only online ResearchScanner cannot fetch historical derivatives");
  },
  async *streamBars() {
    throw new Error("Read-only online ResearchScanner cannot open live bar streams");
  },
  async *streamDerivatives() {
    throw new Error("Read-only online ResearchScanner cannot open live derivative streams");
  },
  async close() {},
};

function createReadOnlyScanDataFoundation(dataFoundation: TalariaDataFoundation): DataFoundationPort {
  const shadow = Object.create(dataFoundation) as TalariaDataFoundation;
  Object.defineProperties(shadow, {
    autoBackfillOnEmpty: { value: false, writable: false, enumerable: false, configurable: false },
    feed: { value: READONLY_SCAN_FEED, writable: false, enumerable: false, configurable: false },
  });
  const readOnlyInstruments: InstrumentCatalog = {
    get: (id) => dataFoundation.instruments.get(id),
    list: (filter) => dataFoundation.instruments.list(filter),
    findBySymbol: (venue, symbol) => dataFoundation.instruments.findBySymbol(venue, symbol),
  };
  const forbidWrite = (op: string): never => {
    throw new Error(`Read-only ResearchScanner DataFoundationPort forbids '${op}'`);
  };
  return {
    instruments: readOnlyInstruments,
    listVenues: () => dataFoundation.listVenues(),
    listVenueCapabilities: () => dataFoundation.listVenueCapabilities(),
    getVenueCapability: (venue) => dataFoundation.getVenueCapability(venue),
    discoverVenueInstruments: () => forbidWrite("discoverVenueInstruments"),
    registerInstrument: () => forbidWrite("registerInstrument"),
    subscribeRealtime: () => forbidWrite("subscribeRealtime"),
    subscribeDerivatives: () => forbidWrite("subscribeDerivatives"),
    subscribeMarketTickers: () => forbidWrite("subscribeMarketTickers"),
    getLatestMarketTickers: (venue) => dataFoundation.getLatestMarketTickers(venue),
    getLatestDerivatives: (id) => dataFoundation.getLatestDerivatives(id),
    getFeedStatuses: () => dataFoundation.getFeedStatuses(),
    getFeedMode: () => dataFoundation.getFeedMode(),
    onFeedStatus: (listener) => dataFoundation.onFeedStatus(listener),
    onDerivativeTick: (listener) => dataFoundation.onDerivativeTick(listener),
    onBarsBackfilled: (listener) => dataFoundation.onBarsBackfilled(listener),
    onDerivativesBackfilled: (listener) => dataFoundation.onDerivativesBackfilled(listener),
    enqueueDownloadJob: () => forbidWrite("enqueueDownloadJob"),
    listDownloadJobs: () => dataFoundation.listDownloadJobs(),
    controlDownloadJob: () => forbidWrite("controlDownloadJob"),
    onDownloadJobUpdated: (listener) => dataFoundation.onDownloadJobUpdated(listener),
    listLocalDatasets: () => dataFoundation.listLocalDatasets(),
    syncLocalDatasets: () => forbidWrite("syncLocalDatasets"),
    isArchivedInstrument: (id) => dataFoundation.isArchivedInstrument(id),
    promoteToArchivedDataset: () => forbidWrite("promoteToArchivedDataset"),
    getViewingCacheStats: () => dataFoundation.getViewingCacheStats(),
    clearViewingCache: () => forbidWrite("clearViewingCache"),
    deleteArchivedDataset: () => forbidWrite("deleteArchivedDataset"),
    ensureRecentHistory: () => forbidWrite("ensureRecentHistory"),
    warmupViewingHistory: () => forbidWrite("warmupViewingHistory"),
    refreshMarketData: () => forbidWrite("refreshMarketData"),
    queryPit: (opts) => shadow.queryPit(opts),
    queryHistoricalRange: (opts) =>
      shadow.queryHistoricalRange({ ...opts, localOnly: true }),
    freezeEvidenceSnapshot: () => forbidWrite("freezeEvidenceSnapshot"),
    getEvidenceSnapshot: (id) => dataFoundation.getEvidenceSnapshot(id),
    listEvidenceSnapshots: (filter) => dataFoundation.listEvidenceSnapshots(filter),
  };
}

function assertAndRecordDataDirMode(dataDir: string, mode: DaemonRunMode, tsUtc: number): void {
  const markerPath = path.join(dataDir, DAEMON_MODE_MARKER_FILE);
  if (existsSync(markerPath)) {
    let existingMode: unknown;
    try {
      const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { mode?: unknown };
      existingMode = parsed.mode;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read daemon mode marker at "${markerPath}": ${msg}`);
    }
    if ((existingMode === "live" || existingMode === "demo") && existingMode !== mode) {
      throw new Error(
        `Data directory "${dataDir}" is initialized for "${existingMode}" mode and cannot be used in "${mode}" mode. Use a separate --data-dir (default live: ~/.talaria/v2-data, demo: ~/.talaria/v2-demo-data).`,
      );
    }
  }
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    markerPath,
    `${JSON.stringify({ mode, updatedTs: tsUtc }, null, 2)}\n`,
    "utf8",
  );
}

export function resolveDefaultDataDir(mode: DaemonRunMode = "live"): string {
  const fromEnv = process.env.TALARIA_DATA_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  const dirName = mode === "demo" ? "v2-demo-data" : "v2-data";
  return path.join(os.homedir(), ".talaria", dirName);
}

function resolvePluginsDir(explicitDir?: string): string | undefined {
  if (explicitDir && explicitDir.trim().length > 0) {
    return path.resolve(explicitDir);
  }
  const cwdPlugins = path.resolve(process.cwd(), "plugins");
  if (existsSync(cwdPlugins)) {
    return cwdPlugins;
  }
  return undefined;
}

/**
 * Assembles and starts the complete Talaria v2 local runtime:
 * `TalariaDataFoundation` + `PluginRegistry` + `DeterministicCore` + `PermissionGateway` + `GatewayServer`.
 */
export async function startTalariaDaemon(
  options: TalariaDaemonOptions = {},
): Promise<TalariaDaemon> {
  if (options.demoFixtures && options.live) {
    throw new Error("--demo-fixtures and --live are mutually exclusive");
  }

  const mode: DaemonRunMode = options.demoFixtures ? "demo" : "live";
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : resolveDefaultDataDir(mode);
  const pluginsDir = resolvePluginsDir(options.pluginsDir);
  const userPluginsDir = options.userPluginsDir
    ? path.resolve(options.userPluginsDir)
    : path.join(dataDir, "user-plugins");
  const now = options.now ?? (() => Date.now());
  assertAndRecordDataDirMode(dataDir, mode, now());

  const marketHubConfig =
    mode === "live" && !options.marketFeed ? readMarketDataHubConfig(dataDir) : undefined;
  const marketProxy =
    mode === "live" && !options.marketFeed && !marketHubConfig
      ? readMarketDataProxy(dataDir)
      : undefined;
  const ownsHealthMonitor = !options.healthMonitor;
  const { dbPath: configuredHealthDbPath, ...restHealthOptions } = options.healthOptions ?? {};
  const resolvedHealthDbPath =
    configuredHealthDbPath === null
      ? undefined
      : (configuredHealthDbPath ?? path.join(dataDir, "health.sqlite"));
  const healthMonitor =
    options.healthMonitor ??
    new SystemHealthMonitor({
      ...restHealthOptions,
      ...(resolvedHealthDbPath !== undefined ? { dbPath: resolvedHealthDbPath } : {}),
      now,
    });
  const demoFaults = createDemoHealthFaultController(healthMonitor, now);

  const demoBundle = options.demoFixtures ? buildDefaultDemoFixtures() : null;
  let fixtureFeed: FixtureMarketFeed | null = null;
  let feed: MarketFeed;

  if (options.marketFeed) {
    feed = options.marketFeed;
  } else if (options.demoFixtures) {
    if (options.fixtureFilePath) {
      fixtureFeed = FixtureMarketFeed.fromFile(options.fixtureFilePath);
    } else if (options.fixturePayload) {
      fixtureFeed = new FixtureMarketFeed(options.fixturePayload);
    } else {
      fixtureFeed = new FixtureMarketFeed(demoBundle!.payload);
    }
    feed = fixtureFeed;
  } else if (marketHubConfig) {
    feed = new RemoteHubMarketFeed({
      hubUrl: marketHubConfig.url,
      authToken: marketHubConfig.token,
      health: healthMonitor,
      now,
      ...(marketHubConfig.pingIntervalMs !== undefined
        ? { pingIntervalMs: marketHubConfig.pingIntervalMs }
        : {}),
      ...(marketHubConfig.pongTimeoutMs !== undefined
        ? { pongTimeoutMs: marketHubConfig.pongTimeoutMs }
        : {}),
      ...(marketHubConfig.restTimeoutMs !== undefined
        ? { restTimeoutMs: marketHubConfig.restTimeoutMs }
        : {}),
    });
  } else {
    feed = new MultiVenueMarketFeed({
      now,
      health: healthMonitor,
      okxOptions: marketProxy,
      binanceOptions: {
        ...marketProxy,
        rateLimitStatePath: path.join(dataDir, "binance-rate-limit-state.json"),
      },
    });
  }

  const dataFoundation = new TalariaDataFoundation({
    dataDir,
    feed,
    health: healthMonitor,
    flushThreshold: options.demoFixtures ? 5_000 : undefined,
    autoBackfillOnEmpty: Boolean(options.demoFixtures || options.live),
    now,
  });

  const registry = new PluginRegistry({ pluginsDir, userPluginsDir });
  const core = new DeterministicCore({
    dataFoundation,
    registry,
    dbPath: path.join(dataDir, "core_state.sqlite"),
    healthReporter: healthMonitor,
    healthReader: healthMonitor,
    enableMarketScanner: true,
    execution: {
      enabled: true,
      allowLiveTrading: options.allowLiveTrading === true,
      ledgerDbPath: path.join(dataDir, "execution_ledger.sqlite"),
    },
    now,
  });
  await core.initialize();

  const readOnlyResearchDf = createReadOnlyScanDataFoundation(dataFoundation);
  const backtestEngine = new BacktestEngine({
    dataFoundation: readOnlyResearchDf,
    registry,
    ledgerRunsDir: path.join(dataDir, "backtest_runs"),
  });

  const agentReplayManager = new AgentReplayManager({
    backtestEngine,
    dbPath: path.join(dataDir, "agent_replays.sqlite"),
    now,
  });

  const defaultResearchScanner = options.researchScanner
    ? undefined
    : createResearchScanner({
        dataFoundation: readOnlyResearchDf,
        registry,
        healthReporter: healthMonitor,
        now,
      });

  const researchJobManager = defaultResearchScanner
    ? new ResearchJobManager({
        scanner: defaultResearchScanner,
        backtestEngine,
        healthReporter: healthMonitor,
        now,
      })
    : undefined;

  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dataDir, "gateway.sqlite"),
    healthReporter: healthMonitor,
    healthReader: healthMonitor,
    researchScanner:
      options.researchScanner ??
      ((request) => defaultResearchScanner!.scan(request)),
    backtestEngine,
    agentReplayManager,
    ...(researchJobManager ? { researchJobManager } : {}),
    maxPendingDraftsPerInstrument: options.maxPendingDraftsPerInstrument,
    now,
  });

  const server = new GatewayServer({
    gateway,
    dataDir,
    ...(options.port !== undefined ? { port: options.port } : {}),
    mode,
    now,
  });

  const streamStops: Array<() => void> = [];
  let demoTimer: NodeJS.Timeout | null = null;
  let compactionTimer: NodeJS.Timeout | null = null;
  let demoCutoffTs = now();
  let stopped = false;

  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (compactionTimer) {
      clearTimeout(compactionTimer);
      compactionTimer = null;
    }
    if (demoTimer) {
      clearInterval(demoTimer);
      demoTimer = null;
    }
    for (const stopStream of streamStops) {
      stopStream();
    }
    streamStops.length = 0;
    fixtureFeed?.complete();
    await agentReplayManager.dispose();
    await researchJobManager?.dispose();
    await server.stop();
    await gateway.dispose();
    core.close();
    await dataFoundation.close();
    await healthMonitor.flush();
    if (ownsHealthMonitor) {
      await healthMonitor.close();
    }
  };

  try {
    if (options.demoFixtures) {
      for (const id of ["BINANCE:BTC-USDT-PERP", "BTC-USDT-PERP"] as const) {
        await dataFoundation.backfill({
          instrumentId: id,
          timeframe: "1m",
          includeDerivatives: true,
        });
        for (const tf of ["15m", "1h", "4h", "1d", "1w", "1M"] as const) {
          await dataFoundation.backfill({
            instrumentId: id,
            timeframe: tf,
          });
        }
      }
      await dataFoundation.backfill({
        instrumentId: "OKX:BTC-USDT-PERP",
        timeframe: "1m",
        includeDerivatives: true,
      });
      await dataFoundation.backfill({
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "1m",
        includeDerivatives: true,
      });
      await dataFoundation.backfill({
        instrumentId: "OKX:ETH-USDT-PERP",
        timeframe: "1m",
        includeDerivatives: true,
      });
      await dataFoundation.backfill({
        instrumentId: "ETH-USDT-PERP",
        timeframe: "1m",
      });

      demoCutoffTs = demoBundle ? demoBundle.cutoffTs : now();
      await core.computeChartState("BINANCE:BTC-USDT-PERP", "1m", demoCutoffTs, {
        persistOverlays: true,
      });
      await core.computeChartState("BTC-USDT-PERP", "1m", demoCutoffTs, {
        persistOverlays: true,
      });

      await core.setFocusedStreams(options.streamInstruments ?? DEFAULT_STREAM_TARGETS);

      if (options.demoFaultScenario) {
        demoFaults.inject(options.demoFaultScenario);
      }

      const tickIntervalMs = options.demoTickIntervalMs ?? 0;
      if (fixtureFeed && tickIntervalMs > 0 && demoBundle) {
        let step = 0;
        let lastAnchor = demoBundle.lastBtcClose;
        demoTimer = setInterval(() => {
          const binanceTick = buildDemoTick(
            step,
            demoBundle.lastBtcBarTs,
            lastAnchor,
            "BINANCE:BTC-USDT-PERP",
          );
          const legacyTick = buildDemoTick(step, demoBundle.lastBtcBarTs, lastAnchor, "BTC-USDT-PERP");
          step += 1;
          if (binanceTick.isBarClosed) {
            lastAnchor = binanceTick.bar.close;
          }
          fixtureFeed?.pushTick(binanceTick);
          fixtureFeed?.pushTick(legacyTick);
        }, tickIntervalMs);
        demoTimer.unref();
      }
    } else if (options.live) {
      await core.setFocusedStreams(options.streamInstruments ?? DEFAULT_STREAM_TARGETS);
      const scheduleStartupCompaction = (delayMs: number): void => {
        if (stopped) return;
        compactionTimer = setTimeout(() => {
          compactionTimer = null;
          if (stopped) return;
          void dataFoundation
            .compactColdPartitions({ minPartitions: 8, maxBuckets: 25 })
            .then((res) => {
              if (!stopped && res.bucketsCompacted >= 25) {
                scheduleStartupCompaction(1_000);
              }
            })
            .catch(() => {});
        }, delayMs);
        compactionTimer.unref();
      };
      scheduleStartupCompaction(3_000);
    }

    const descriptor = await server.start();

    return {
      dataDir,
      healthMonitor,
      demoFaults,
      dataFoundation,
      registry,
      core,
      gateway,
      server,
      descriptor,
      demoCutoffTs,
      setResearchScanner(scanner) {
        gateway.setResearchScanner(scanner);
      },
      stop: stopAll,
    };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
