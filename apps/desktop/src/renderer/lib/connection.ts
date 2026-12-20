import type { TalariaBridge, TalariaConnectionConfig } from "../../shared/bridge.js";

export type ConnectionSource = "electron-bridge" | "query-params" | "dev-endpoint";

export interface ResolvedConnectionConfig extends TalariaConnectionConfig {
  readonly source: ConnectionSource;
}

export interface ResolveConnectionOptions {
  readonly bridge?: TalariaBridge;
  readonly search?: string;
  readonly fetchFn?: typeof fetch;
}

declare global {
  interface Window {
    talariaBridge?: TalariaBridge;
  }
}

/**
 * Resolves gateway connection info strictly via:
 * 1. Electron contextBridge (`window.talariaBridge`)
 * 2. Explicit URL query params (`?baseUrl=...&wsUrl=...&token=...`)
 * 3. Vite dev/preview middleware endpoint (`/__talaria/connection.json`)
 */
export async function resolveConnectionConfig(
  options: ResolveConnectionOptions = {},
): Promise<ResolvedConnectionConfig> {
  const bridge =
    options.bridge ??
    (typeof window !== "undefined" ? window.talariaBridge : undefined);

  if (bridge && typeof bridge.getConnectionConfig === "function") {
    const cfg = await bridge.getConnectionConfig();
    if (cfg && cfg.baseUrl && cfg.wsUrl && cfg.humanToken) {
      return {
        ...cfg,
        source: "electron-bridge",
      };
    }
  }

  const search =
    options.search ??
    (typeof window !== "undefined" ? window.location.search : "");
  const params = new URLSearchParams(search);
  const baseUrl = params.get("baseUrl");
  const wsUrl = params.get("wsUrl");
  const token = params.get("token") ?? params.get("humanToken");
  if (baseUrl && wsUrl && token) {
    return {
      baseUrl,
      wsUrl,
      humanToken: token,
      source: "query-params",
    };
  }

  const fetchImpl =
    options.fetchFn ?? (typeof fetch === "function" ? fetch.bind(globalThis) : undefined);
  if (fetchImpl) {
    const res = await fetchImpl("/__talaria/connection.json", {
      headers: { accept: "application/json" },
    });
    if (res.ok) {
      const json = (await res.json()) as Partial<TalariaConnectionConfig>;
      if (json.baseUrl && json.wsUrl && json.humanToken) {
        return {
          baseUrl: json.baseUrl,
          wsUrl: json.wsUrl,
          humanToken: json.humanToken,
          ...(json.keepDaemonOnClose !== undefined
            ? { keepDaemonOnClose: json.keepDaemonOnClose }
            : {}),
          source: "dev-endpoint",
        };
      }
    }
  }

  let isZh = true;
  try {
    const stored = globalThis.window?.localStorage?.getItem("talaria.locale");
    if (stored === "en") isZh = false;
  } catch {
    // Ignore storage access restrictions
  }
  throw new Error(
    isZh
      ? "无法从桌面端桥接、查询参数或 /__talaria/connection.json 解析 Talaria 网关连接配置"
      : "Unable to resolve Talaria gateway connection config from bridge, query params, or /__talaria/connection.json",
  );
}
