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

function talariaConnectionPlugin(): Plugin {
  const middleware = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): void => {
    if (req.url !== "/__talaria/connection.json") {
      next();
      return;
    }
    const payload = resolveConnectionMiddlewarePayload();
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

  return {
    name: "talaria-connection-endpoint",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  plugins: [react(), talariaConnectionPlugin()],
  base: "./",
  resolve: {
    conditions: ["development"],
  },
  build: {
    outDir: "dist/renderer",
    emptyOutDir: false,
  },
});
