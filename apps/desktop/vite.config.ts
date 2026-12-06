import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function resolveConnectionMiddlewarePayload(): string | null {
  const envBase = process.env.TALARIA_DAEMON_BASE_URL;
  const envWs = process.env.TALARIA_DAEMON_WS_URL;
  const envToken = process.env.TALARIA_HUMAN_TOKEN;
  if (envBase && envWs && envToken) {
    return JSON.stringify({
      baseUrl: envBase,
      wsUrl: envWs,
      humanToken: envToken,
      keepDaemonOnClose: false,
    });
  }

  const dataDir =
    process.env.TALARIA_DATA_DIR?.trim() || path.join(os.homedir(), ".talaria", "v2-data");
  const descriptorPath = path.join(dataDir, "runtime", "service-descriptor.json");
  if (!existsSync(descriptorPath)) {
    return null;
  }

  try {
    const raw = JSON.parse(readFileSync(descriptorPath, "utf8")) as {
      baseUrl?: string;
      wsUrl?: string;
      tokens?: { HUMAN?: string };
    };
    if (raw.baseUrl && raw.wsUrl && raw.tokens?.HUMAN) {
      return JSON.stringify({
        baseUrl: raw.baseUrl,
        wsUrl: raw.wsUrl,
        humanToken: raw.tokens.HUMAN,
        keepDaemonOnClose: false,
      });
    }
  } catch {
    return null;
  }
  return null;
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function readSingleHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.length === 1 ? value[0] : undefined;
  }
  return value;
}

export function isLoopbackHostHeader(hostHeader: string | string[] | undefined): boolean {
  const single = readSingleHeader(hostHeader)?.trim();
  if (!single) return false;
  const match = LOOPBACK_HOST_RE.exec(single);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

export function isLoopbackOriginHeader(originHeader: string | string[] | undefined): boolean {
  if (originHeader === undefined) return true;
  const single = readSingleHeader(originHeader)?.trim();
  if (!single || single === "null") return false;
  try {
    const parsed = new URL(single);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export function isAllowedSecFetchSite(header: string | string[] | undefined): boolean {
  if (header === undefined) return true;
  const single = readSingleHeader(header)?.trim().toLowerCase();
  if (!single) return false;
  return single === "same-origin" || single === "none";
}

export function isAllowedConnectionRequest(req: IncomingMessage): boolean {
  return (
    isLoopbackHostHeader(req.headers.host) &&
    isLoopbackOriginHeader(req.headers.origin) &&
    isAllowedSecFetchSite(req.headers["sec-fetch-site"])
  );
}

export function createTalariaConnectionMiddleware(
  payloadResolver: () => string | null = resolveConnectionMiddlewarePayload,
) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const urlPath = req.url?.split("?")[0];
    if (urlPath !== "/__talaria/connection.json") {
      next();
      return;
    }
    if (!isAllowedConnectionRequest(req)) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    const payload = payloadResolver();
    if (!payload) {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Talaria daemon descriptor not available" }));
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(payload);
  };
}

export function talariaConnectionPlugin(): Plugin {
  const middleware = createTalariaConnectionMiddleware();

  return {
    name: "talaria-connection-endpoint",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  plugins: [react(), talariaConnectionPlugin()],
  base: "./",
  server: {
    host: "127.0.0.1",
  },
  resolve: {
    conditions: ["development"],
  },
  build: {
    outDir: "dist/renderer",
    emptyOutDir: false,
  },
});
