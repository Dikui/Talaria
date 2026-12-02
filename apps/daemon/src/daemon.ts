import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Timeframe } from "@talaria/types";
import {
  FixtureMarketFeed,
  MultiVenueMarketFeed,
  TalariaDataFoundation,
  type FixtureFeedPayload,
  type MarketFeed,
} from "@talaria/data-foundation";
import { DeterministicCore, PluginRegistry } from "@talaria/core";
import { createResearchScanner } from "@talaria/research";
import {
  GatewayServer,
  PermissionGateway,
  type HistoricalScanInput,
  type ServiceDescriptor,
} from "@talaria/gateway";
import {
  buildDefaultDemoFixtures,
  buildDemoLiquidation,
  buildDemoOrderBookSummary,
  buildDemoTick,
} from "./demo-fixtures.js";

export interface StreamTarget {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
}

export interface TalariaDaemonOptions {
  readonly dataDir?: string;
  readonly pluginsDir?: string;
  readonly port?: number;
  readonly demoFixtures?: boolean;
  readonly live?: boolean;
  readonly fixturePayload?: FixtureFeedPayload;
  readonly fixtureFilePath?: string;
  readonly marketFeed?: MarketFeed;
  readonly researchScanner?: HistoricalScanInput;
  readonly streamInstruments?: readonly StreamTarget[];
  readonly maxPendingDraftsPerInstrument?: number;
  readonly demoTickIntervalMs?: number;
  readonly now?: () => number;
}

export interface TalariaDaemon {
  readonly dataDir: string;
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

export function resolveDefaultDataDir(): string {
  const fromEnv = process.env.TALARIA_DATA_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return path.join(os.homedir(), ".talaria", "v2-data");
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

  const dataDir = options.dataDir ? path.resolve(options.dataDir) : resolveDefaultDataDir();
  const pluginsDir = resolvePluginsDir(options.pluginsDir);
  const now = options.now ?? (() => Date.now());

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
  } else {
    feed = new MultiVenueMarketFeed({ now });
  }

  const dataFoundation = new TalariaDataFoundation({
    dataDir,
    feed,
    flushThreshold: options.demoFixtures ? 5_000 : undefined,
    autoBackfillOnEmpty: Boolean(options.demoFixtures || options.live),
    now,
  });

  const registry = new PluginRegistry({ pluginsDir });
  const core = new DeterministicCore({
    dataFoundation,
    registry,
    dbPath: path.join(dataDir, "core_state.sqlite"),
    now,
  });
  await core.initialize();

  const defaultResearchScanner = options.researchScanner
    ? undefined
    : createResearchScanner({ dataFoundation, registry, now });

  const gateway = new PermissionGateway({
    dataFoundation,
    core,
    dbPath: path.join(dataDir, "gateway.sqlite"),
    researchScanner:
      options.researchScanner ??
      ((request) => defaultResearchScanner!.scan(request)),
    maxPendingDraftsPerInstrument: options.maxPendingDraftsPerInstrument,
    now,
  });

  const server = new GatewayServer({
    gateway,
    dataDir,
    port: options.port ?? 0,
    now,
  });

  const streamStops: Array<() => void> = [];
  let demoTimer: NodeJS.Timeout | null = null;
  let demoCutoffTs = now();
  let stopped = false;

  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (demoTimer) {
      clearInterval(demoTimer);
      demoTimer = null;
    }
    for (const stopStream of streamStops) {
      stopStream();
    }
    streamStops.length = 0;
    fixtureFeed?.complete();
    await server.stop();
    gateway.close();
    core.close();
    await dataFoundation.close();
  };

  try {
    if (options.demoFixtures) {
      if (
        !options.fixtureFilePath &&
        !options.fixturePayload &&
        demoBundle?.payload.orderBookSummaries
      ) {
        const sortedSummaries = [...demoBundle.payload.orderBookSummaries].sort(
          (a, b) => a.tsEvent - b.tsEvent || a.tsAvailable - b.tsAvailable,
        );
        for (const summary of sortedSummaries) {
          await dataFoundation.ingestOrderBookSummary(summary, { throttleStream: true });
        }
      }

      await dataFoundation.backfill({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        includeDerivatives: true,
      });
      await dataFoundation.backfill({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "15m",
      });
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
        instrumentId: "BTC-USDT-PERP",
        timeframe: "1m",
        includeDerivatives: true,
      });
      await dataFoundation.backfill({
        instrumentId: "BTC-USDT-PERP",
        timeframe: "15m",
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
          const obSummary = buildDemoOrderBookSummary(
            step,
            demoBundle.lastBtcBarTs,
            binanceTick.bar.close,
            "BINANCE:BTC-USDT-PERP",
          );
          const maybeLiq =
            step % 3 === 0
              ? buildDemoLiquidation(
                  step,
                  demoBundle.lastBtcBarTs,
                  binanceTick.bar.close,
                  "BINANCE:BTC-USDT-PERP",
                )
              : null;
          step += 1;
          if (binanceTick.isBarClosed) {
            lastAnchor = binanceTick.bar.close;
          }
          fixtureFeed?.pushTick(binanceTick);
          fixtureFeed?.pushTick(legacyTick);
          fixtureFeed?.pushOrderBookSummary(obSummary);
          if (maybeLiq) {
            fixtureFeed?.pushLiquidation(maybeLiq);
          }
        }, tickIntervalMs);
        demoTimer.unref();
      }
    } else if (options.live) {
      await core.setFocusedStreams(options.streamInstruments ?? DEFAULT_STREAM_TARGETS);
    }

    const descriptor = await server.start();

    return {
      dataDir,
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
