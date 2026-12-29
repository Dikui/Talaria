import { pathToFileURL } from "node:url";
import { startTalariaDaemon } from "./daemon.js";

export interface DaemonCliArgs {
  readonly dataDir?: string;
  readonly pluginsDir?: string;
  readonly userPluginsDir?: string;
  readonly port?: number;
  readonly demoFixtures: boolean;
  readonly live: boolean;
  readonly help: boolean;
}

export function parseDaemonCliArgs(argv: readonly string[]): DaemonCliArgs {
  let dataDir: string | undefined;
  let pluginsDir: string | undefined;
  let userPluginsDir: string | undefined;
  let port: number | undefined;
  let demoFixtures = false;
  let live = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--demo-fixtures":
        demoFixtures = true;
        break;
      case "--live":
        live = true;
        break;
      case "--data-dir": {
        const val = argv[i + 1];
        if (!val || val.startsWith("--")) {
          throw new Error("--data-dir requires a path argument");
        }
        dataDir = val;
        i += 1;
        break;
      }
      case "--plugins-dir": {
        const val = argv[i + 1];
        if (!val || val.startsWith("--")) {
          throw new Error("--plugins-dir requires a path argument");
        }
        pluginsDir = val;
        i += 1;
        break;
      }
      case "--user-plugins-dir": {
        const val = argv[i + 1];
        if (!val || val.startsWith("--")) {
          throw new Error("--user-plugins-dir requires a path argument");
        }
        userPluginsDir = val;
        i += 1;
        break;
      }
      case "--port": {
        const raw = argv[i + 1];
        if (!raw || raw.startsWith("--")) {
          throw new Error("--port requires an integer argument");
        }
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port value: ${raw}`);
        }
        port = parsed;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  if (demoFixtures && live) {
    throw new Error("--demo-fixtures and --live are mutually exclusive");
  }

  return {
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(pluginsDir !== undefined ? { pluginsDir } : {}),
    ...(userPluginsDir !== undefined ? { userPluginsDir } : {}),
    ...(port !== undefined ? { port } : {}),
    demoFixtures,
    live,
    help,
  };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: talaria-daemon [options]",
      "",
      "Options:",
      "  --data-dir <path>      Override data directory (default: TALARIA_DATA_DIR or ~/.talaria/v2-data; ~/.talaria/v2-demo-data with --demo-fixtures)",
      "  --plugins-dir <path>   Override built-in plugins directory",
      "  --user-plugins-dir <path>  Override isolated user plugins directory (default: <data-dir>/user-plugins)",
      "  --port <number>        Loopback HTTP/WS/MCP port (default: 47821 or TALARIA_GATEWAY_PORT; pass 0 for ephemeral)",
      "  --demo-fixtures        Run offline with deterministic sample bars & derivatives",
      "  --live                 Start multi-venue/Market Hub live market data stream (execution remains paper-only)",
      "  -h, --help             Show help",
      "",
    ].join("\n"),
  );
}

export async function runDaemonCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseDaemonCliArgs(argv);
  if (args.help) {
    printUsage();
    return;
  }

  const daemon = await startTalariaDaemon({
    dataDir: args.dataDir,
    pluginsDir: args.pluginsDir,
    userPluginsDir: args.userPluginsDir,
    port: args.port,
    demoFixtures: args.demoFixtures,
    live: args.live,
    demoTickIntervalMs: args.demoFixtures ? 1_000 : 0,
  });

  process.stdout.write(
    `${JSON.stringify({
      event: "talaria.daemon.started",
      pid: daemon.descriptor.pid,
      baseUrl: daemon.descriptor.baseUrl,
      wsUrl: daemon.descriptor.wsUrl,
      mcpUrl: daemon.descriptor.mcpUrl,
      dataDir: daemon.dataDir,
      demoFixtures: args.demoFixtures,
      live: args.live,
    })}\n`,
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(
      `${JSON.stringify({ event: "talaria.daemon.stopping", signal })}\n`,
    );
    void daemon
      .stop()
      .then(() => {
        process.exitCode = 0;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Failed to stop Talaria daemon cleanly: ${message}\n`);
        process.exitCode = 1;
      });
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runDaemonCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Talaria daemon startup failed: ${message}\n`);
    process.exitCode = 1;
  });
}
