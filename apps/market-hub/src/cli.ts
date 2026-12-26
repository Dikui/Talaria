import { pathToFileURL } from "node:url";
import { loadHubConfig } from "./config.js";
import { MarketHubServer } from "./server.js";

export interface HubCliArgs {
  readonly configPath?: string;
  readonly help: boolean;
}

export function parseHubCliArgs(argv: readonly string[]): HubCliArgs {
  let configPath: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--config": {
        const value = argv[i + 1];
        if (!value || value.startsWith("--")) {
          throw new Error("--config requires a file path argument");
        }
        configPath = value;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    help,
  };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: talaria-market-hub [options]",
      "",
      "Options:",
      "  --config <path>   Path to JSON configuration file",
      "  -h, --help        Show help",
      "",
      "Environment overrides:",
      "  TALARIA_HUB_TOKEN            Required static Bearer token (overrides config authToken)",
      "  TALARIA_HUB_HOST             Bind address (default: 127.0.0.1)",
      "  TALARIA_HUB_PORT             TCP port (default: 8787)",
      "  TALARIA_HUB_DATA_DIR         SQLite buffer directory (default: ./data/market-hub)",
      "  TALARIA_HUB_RETENTION_HOURS  Buffer retention hours (default: 48)",
      "",
    ].join("\n"),
  );
}

export async function runMarketHubCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseHubCliArgs(argv);
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadHubConfig({
    ...(args.configPath ? { configPath: args.configPath } : {}),
  });
  const server = MarketHubServer.fromConfig(config);
  const started = await server.start();

  process.stdout.write(
    `[market-hub] listening on ${started.baseUrl} (ws: ${started.wsUrl}, hubBootId: ${started.hubBootId})\n`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write(`[market-hub] received ${signal}, shutting down...\n`);
    void started
      .close()
      .then(() => {
        process.exitCode = 0;
      })
      .catch((err) => {
        process.stderr.write(
          `[market-hub] shutdown error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exitCode = 1;
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

const isMain =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  runMarketHubCli().catch((err) => {
    process.stderr.write(
      `[market-hub] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
