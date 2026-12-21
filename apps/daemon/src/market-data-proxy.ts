import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

function loopbackProxy(port: unknown, field: string): string {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`market-data-proxy.json requires an integer ${field} from 1 to 65535`);
  }
  return `http://127.0.0.1:${port}`;
}

// Only applied to public feeds. The process proxy and authenticated clients are unchanged.
export function readMarketDataProxy(dataDir: string) {
  const file = path.join(dataDir, "market-data-proxy.json");
  if (!existsSync(file)) return undefined;
  const config = JSON.parse(readFileSync(file, "utf8"));
  const wsProxyUrl = loopbackProxy(config?.port, "port");
  if (config.restPort === undefined) return { proxyUrl: wsProxyUrl };

  return {
    proxyUrl: loopbackProxy(config.restPort, "restPort"),
    wsProxyUrl,
    retryRestPoll: true,
    restTimeoutMs: 10_000,
    batchRestTimeoutMs: 15_000,
  };
}
